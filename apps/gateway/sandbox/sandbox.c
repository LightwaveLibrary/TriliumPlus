/*
 * Starts a program that can only reach the files named on its command line, and that can't touch the
 * other processes of the same system user. The gateway starts each person's Trilium with it, because a
 * script in one Trilium must not reach the notes of another person, `gateway.db` or `secret.key`.
 *
 *   triliumplus-sandbox --probe
 *   triliumplus-sandbox [--read PATH]... [--write PATH]... [--bind PORT] -- PROGRAM [ARGUMENT]...
 *
 * Landlock confines the files, the memory of other processes (also through `/proc`) and, on newer
 * kernels, signals and the ports to listen on. It needs no privileges, so it works in a rootless
 * container. A seccomp filter closes what Landlock leaves open. Both last for the life of the process
 * and of everything that it starts. Any step that fails ends the helper before the program starts.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__x86_64__)
#define AUDIT_ARCH_CURRENT AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define AUDIT_ARCH_CURRENT AUDIT_ARCH_AARCH64
#else
#error "The seccomp filter does not know this architecture."
#endif

/* The Landlock interface is spelled out here, so that older kernel headers can build the helper. */
#define SYS_LANDLOCK_CREATE_RULESET 444
#define SYS_LANDLOCK_ADD_RULE 445
#define SYS_LANDLOCK_RESTRICT_SELF 446
#define CREATE_RULESET_VERSION 1
#define RULE_PATH_BENEATH 1
#define RULE_NET_PORT 2

#define FS_EXECUTE (1ULL << 0)
#define FS_WRITE_FILE (1ULL << 1)
#define FS_READ_FILE (1ULL << 2)
#define FS_READ_DIR (1ULL << 3)
#define FS_ALL_ABI_1 ((1ULL << 13) - 1)
#define FS_REFER (1ULL << 13)
#define FS_TRUNCATE (1ULL << 14)
#define FS_IOCTL_DEV (1ULL << 15)
#define NET_BIND_TCP (1ULL << 0)
#define SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define SCOPE_SIGNAL (1ULL << 1)

#define FS_READ (FS_EXECUTE | FS_READ_FILE | FS_READ_DIR)
/* The rights that a rule for a file, not a folder, can hold. */
#define FS_FILE (FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV)

struct ruleset_attr {
    uint64_t handled_access_fs;
    uint64_t handled_access_net;
    uint64_t scoped;
};

struct path_beneath_attr {
    uint64_t allowed_access;
    int32_t parent_fd;
} __attribute__((packed));

struct net_port_attr {
    uint64_t allowed_access;
    uint64_t port;
};

static void fail(const char *what) {
    fprintf(stderr, "triliumplus-sandbox: %s: %s\n", what, strerror(errno));
    exit(125);
}

static void usage(void) {
    fprintf(stderr, "usage: triliumplus-sandbox [--read PATH]... [--write PATH]... [--bind PORT] -- PROGRAM [ARGUMENT]...\n");
    exit(125);
}

static int landlock_abi(void) {
    long abi = syscall(SYS_LANDLOCK_CREATE_RULESET, NULL, 0, CREATE_RULESET_VERSION);
    return abi < 0 ? 0 : (int) abi;
}

static uint64_t handled_fs(int abi) {
    uint64_t rights = FS_ALL_ABI_1;
    if (abi >= 2) rights |= FS_REFER;
    if (abi >= 3) rights |= FS_TRUNCATE;
    if (abi >= 5) rights |= FS_IOCTL_DEV;
    return rights;
}

static void allow_path(int ruleset, const char *path, uint64_t access) {
    struct path_beneath_attr rule = { .allowed_access = access };
    rule.parent_fd = open(path, O_PATH | O_CLOEXEC);
    if (rule.parent_fd < 0) fail(path);
    struct stat info;
    if (fstat(rule.parent_fd, &info)) fail(path);
    if (!S_ISDIR(info.st_mode)) rule.allowed_access &= FS_FILE;
    if (syscall(SYS_LANDLOCK_ADD_RULE, ruleset, RULE_PATH_BENEATH, &rule, 0)) fail(path);
    close(rule.parent_fd);
}

#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define DENY BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)

static struct sock_filter filter[256];
static unsigned short filter_length = 0;

static void emit(struct sock_filter instruction) {
    if (filter_length >= sizeof(filter) / sizeof(filter[0])) {
        errno = E2BIG;
        fail("seccomp filter");
    }
    filter[filter_length++] = instruction;
}

/* The number of the system call is in the accumulator before and after each of these. */
static void deny(int number) {
    emit((struct sock_filter) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, number, 0, 1));
    emit((struct sock_filter) DENY);
}

/* Denies the call unless the low half of its first argument, a process ID, is `value`. */
static void deny_other_process(int number, uint32_t value) {
    emit((struct sock_filter) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, number, 0, 4));
    emit((struct sock_filter) LOAD(args[0]));
    emit((struct sock_filter) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, value, 1, 0));
    emit((struct sock_filter) DENY);
    emit((struct sock_filter) ALLOW);
}

static void restrict_system_calls(int abi) {
    emit((struct sock_filter) LOAD(arch));
    emit((struct sock_filter) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_CURRENT, 1, 0));
    emit((struct sock_filter) BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS));
    emit((struct sock_filter) LOAD(nr));
#if defined(__x86_64__)
    /* The x32 variants have numbers of their own. */
    emit((struct sock_filter) BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1));
    emit((struct sock_filter) DENY);
#endif

    /* The memory and the open files of other processes. */
    deny(SYS_ptrace);
    deny(SYS_process_vm_readv);
    deny(SYS_process_vm_writev);
    deny(438 /* pidfd_getfd */);
    deny_other_process(SYS_prlimit64, 0);

    /* Landlock doesn't cover the owner, the mode and the extended attributes of files. */
#if defined(SYS_chmod)
    deny(SYS_chmod);
    deny(SYS_chown);
    deny(SYS_lchown);
#endif
    deny(SYS_fchmodat);
    deny(452 /* fchmodat2 */);
    deny(SYS_fchownat);
    deny(SYS_setxattr);
    deny(SYS_lsetxattr);
    deny(SYS_removexattr);
    deny(SYS_lremovexattr);
    deny(463 /* setxattrat */);
    deny(466 /* removexattrat */);
    if (abi < 3) deny(SYS_truncate);

    /* Signals to other processes, which Landlock scopes from version 6 on. */
    if (abi < 6) {
        uint32_t self = (uint32_t) getpid();
        deny_other_process(SYS_kill, self);
        deny_other_process(SYS_tgkill, self);
        deny(SYS_tkill);
        deny(SYS_rt_sigqueueinfo);
        deny(SYS_rt_tgsigqueueinfo);
        deny(424 /* pidfd_send_signal */);
    }

    /* Kernel interfaces that Trilium doesn't use and that a way out of a sandbox often starts from. */
    deny(425 /* io_uring_setup */);
    deny(426 /* io_uring_enter */);
    deny(427 /* io_uring_register */);
    deny(SYS_perf_event_open);
    deny(SYS_bpf);
    deny(SYS_userfaultfd);
    deny(SYS_add_key);
    deny(SYS_request_key);
    deny(SYS_keyctl);
    deny(SYS_unshare);
    deny(SYS_setns);
    deny(SYS_mount);
    deny(SYS_umount2);
    deny(SYS_pivot_root);
    deny(SYS_chroot);
    emit((struct sock_filter) ALLOW);

    struct sock_fprog program = { .len = filter_length, .filter = filter };
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program)) fail("seccomp");
}

/*
 * When the gateway runs as root, the capabilities would open what Landlock closes, such as the environment
 * of other processes. The program keeps only the right to its files whoever owns them.
 */
static void drop_capabilities(void) {
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
    struct __user_cap_data_struct data[2] = { 0 };
    if (syscall(SYS_capget, &header, data)) fail("capget");
    if (!data[0].permitted && !data[1].permitted) return;

    for (int capability = 0; prctl(PR_CAPBSET_READ, capability) >= 0; capability++) {
        if (capability != CAP_DAC_OVERRIDE && prctl(PR_CAPBSET_DROP, capability) && errno != EPERM) fail("capabilities");
    }
    uint32_t kept = data[0].permitted & (1U << CAP_DAC_OVERRIDE);
    memset(data, 0, sizeof(data));
    data[0].permitted = data[0].effective = kept;
    if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0)) fail("capabilities");
    if (syscall(SYS_capset, &header, data)) fail("capset");
    /* Without CAP_SETPCAP the bounding set stays, and an exec as root would give the rest back. */
    if (geteuid() == 0 && prctl(PR_CAPBSET_READ, CAP_SYS_PTRACE) > 0) {
        errno = EPERM;
        fail("the capabilities of root can't be dropped");
    }
}

int main(int argc, char **argv) {
    int abi = landlock_abi();
    if (argc == 2 && !strcmp(argv[1], "--probe")) {
        printf("%d\n", abi);
        return abi ? 0 : 1;
    }
    if (!abi) fail("this kernel has no Landlock");

    struct ruleset_attr attributes = { .handled_access_fs = handled_fs(abi) };
    size_t size = sizeof(attributes.handled_access_fs);
    if (abi >= 4) {
        attributes.handled_access_net = NET_BIND_TCP;
        size = offsetof(struct ruleset_attr, scoped);
    }
    if (abi >= 6) {
        attributes.scoped = SCOPE_SIGNAL | SCOPE_ABSTRACT_UNIX_SOCKET;
        size = sizeof(attributes);
    }
    int ruleset = (int) syscall(SYS_LANDLOCK_CREATE_RULESET, &attributes, size, 0);
    if (ruleset < 0) fail("Landlock");

    int index = 1;
    for (; index < argc && strcmp(argv[index], "--"); index += 2) {
        if (index + 1 >= argc) usage();
        const char *value = argv[index + 1];
        if (!strcmp(argv[index], "--read")) {
            allow_path(ruleset, value, FS_READ);
        } else if (!strcmp(argv[index], "--write")) {
            allow_path(ruleset, value, handled_fs(abi) & ~FS_EXECUTE);
        } else if (!strcmp(argv[index], "--bind")) {
            struct net_port_attr rule = { .allowed_access = NET_BIND_TCP, .port = strtoul(value, NULL, 10) };
            if (abi >= 4 && syscall(SYS_LANDLOCK_ADD_RULE, ruleset, RULE_NET_PORT, &rule, 0)) fail("--bind");
        } else {
            usage();
        }
    }
    if (index + 1 >= argc) usage();

    drop_capabilities();
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) fail("no_new_privs");
    if (syscall(SYS_LANDLOCK_RESTRICT_SELF, ruleset, 0)) fail("Landlock");
    close(ruleset);
    restrict_system_calls(abi);

    execv(argv[index + 1], argv + index + 1);
    fail(argv[index + 1]);
}
