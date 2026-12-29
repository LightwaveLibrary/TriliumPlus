import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

/** What a program needs of the system: its libraries, certificates, time zones and `/proc`. */
const SYSTEM_PATHS = ["/usr", "/lib", "/lib64", "/bin", "/etc", "/proc", "/sys", "/dev/urandom", "/dev/random"];
const PROBE_TIMEOUT_MS = 15_000;

export interface SandboxOptions {
    /** The program built from `sandbox/sandbox.c`. */
    helper: string;
    dataDir: string;
    triliumMain: string;
}

/**
 * Starts each user's Trilium so that it reaches its own folder and the program files, and nothing else in
 * `DATA_DIR`. The work is done by the helper in `sandbox/`, because Node.js can't restrict itself for good.
 */
export class Sandbox {
    private readonly helper: string;
    private readonly readable: string[];

    private constructor(helper: string, readable: string[]) {
        this.helper = helper;
        this.readable = readable;
    }

    /**
     * Resolves to a sandbox that was seen to work here.
     *
     * @throws with the reason when this server can't isolate a process.
     */
    static async create({ helper, dataDir, triliumMain }: SandboxOptions): Promise<Sandbox> {
        if (process.platform !== "linux") throw new Error("Isolation needs Linux.");
        if (!existsSync(helper)) throw new Error(`The isolation helper is missing at ${helper}.`);
        const triliumDir = path.dirname(realpathSync(triliumMain));
        const readable = [
            ...SYSTEM_PATHS,
            // Node.js itself, with the `lib` next to its `bin`, and the build output of Trilium.
            path.dirname(path.dirname(realpathSync(process.execPath))),
            triliumDir,
            // Node.js looks for the package of a module in the folders above it, and Trilium reads its version there.
            path.join(path.dirname(triliumDir), "package.json")
        ].filter((entry) => existsSync(entry));

        const data = realpathSync(dataDir);
        const exposing = readable.map((entry) => realpathSync(entry)).find((entry) => isInside(data, entry));
        if (exposing) throw new Error(`The data folder ${data} is inside ${exposing}, which every user's Trilium can read. Move it elsewhere.`);

        const sandbox = new Sandbox(helper, readable);
        await sandbox.check(data);
        return sandbox;
    }

    /** The program and its arguments that run Node.js with `args`, confined to `userDir` and `port`. */
    command(args: string[], userDir: string, port: number): [string, string[]] {
        return [this.helper, [
            ...this.readable.flatMap((entry) => ["--read", entry]),
            "--write", "/dev/null",
            "--write", userDir,
            "--bind", String(port),
            "--", process.execPath, ...args
        ]];
    }

    /** Runs a program that tries to list the data folder. It must start, and must not succeed. */
    private async check(dataDir: string) {
        const attempt = `try { require("fs").readdirSync(${JSON.stringify(dataDir)}); console.log("open"); } catch (e) { console.log(e.code); }`;
        const [command, args] = this.command(["-e", attempt], "/dev/null", 1);
        let outcome: string;
        try {
            outcome = (await promisify(execFile)(command, args, { env: {}, timeout: PROBE_TIMEOUT_MS })).stdout.trim();
        } catch (error) {
            const { stderr, message } = error as { stderr?: string; message: string };
            throw new Error(`This server can't isolate processes: ${stderr?.trim().split("\n")[0] || message}`);
        }
        if (outcome !== "EACCES") throw new Error("This server doesn't enforce the isolation of processes.");
    }
}

function isInside(inner: string, outer: string): boolean {
    const relative = path.relative(outer, inner);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
