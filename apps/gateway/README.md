# TriliumPlus gateway

The gateway is TriliumPlus's front door. It signs people in, manages the organization's users, and gives
each user a private Trilium of their own, which can't reach the data of the others.

```
browser ──> gateway (:8080) ──> Trilium for user 1 (127.0.0.1, random port, data/users/1)
                            ──> Trilium for user 2 (127.0.0.1, random port, data/users/2)
```

- **First run:** the first person to open the site creates the administrator account (stored as the `owner`
  role). After that, accounts exist only by invite.
- **Roles:** the owner manages everything and is the only one who can make other administrators;
  administrators invite, disable, reset and delete members; members use their own notes.
- **Signed-out requests** of any kind, pages, API calls and share links alike, are redirected to
  `/plus/login` and never reach a Trilium instance.
- **Closed Trilium routes:** Trilium's own password and token logins, ETAPI, the web clipper, OpenID
  sign-in and the setup wizard's sync and restore are answered by the gateway with 404, even for signed-in
  users (`BLOCKED_PREFIXES` in `src/app.ts`). The sync address of a desktop app is the exception, see
  [Syncing the desktop app](#syncing-the-desktop-app).
- **Instances** start at sign-in, run with Trilium's own login turned off on 127.0.0.1 only, and stop
  after `IDLE_MINUTES` without traffic. A new user's database is created empty on first start.
- **Notifications and reminders** run inside each user's Trilium, so they are raised and forwarded only while
  it runs: a reminder that falls due after `IDLE_MINUTES` without traffic waits until the user is back.
  Webhooks and email channels can reach public addresses only, because a local address could be another
  user's Trilium.
- **Upgrading Trilium** migrates each user's database when their Trilium next starts, after saving
  `users/<id>/backup/backup-before-migration.*`. An older version then refuses to open that database, so copy
  the whole `DATA_DIR` before installing a new image.
- **Upgrading the gateway** compares `gateway.db` and `collaboration.db` with the tables this version needs
  (`src/schema.ts`) and only adds what is missing. Nothing is dropped or rewritten, the changes of each database
  are one transaction, and a database that changes is first copied to `DATA_DIR/backups/`, which keeps the
  newest three copies of each. If the copy or the upgrade fails, the gateway doesn't start and the database
  stays as it was. To add a column or a table, add it to the `SCHEMA` in `src/db.ts` or `src/collaboration.ts`; a
  new `NOT NULL` column needs a default. Renaming a column or changing its type needs a step of its own.
- **Update notices** for new Trilium versions are off, and their switch is hidden in Trilium's notification
  settings, because an update arrives with a new TriliumPlus image. Watch this repository's releases for those.
- **Version:** everyone sees the TriliumPlus version and the Trilium version it is built on in **About Trilium
  Notes**, in Trilium's menu. The bottom of the admin page shows them too.
- **Starting over** from Trilium's own options doesn't erase anything here: the gateway reopens the existing
  notes the next time that user's Trilium starts.
- **Collaboration:** a user can share a note or folder with others of the organization, each with read or write
  access, and everybody with access can comment. The person invited gets an email with a link to
  `/plus/shared/<id>`; without an email server, the sharer gets the link to pass on. People can untick **Show me
  in the list of people to share notes with** on their account page (`users.is_listed`), which stops new
  invitations and leaves existing ones alone. Each user keeps a copy of
  the shared notes in their own database, and their Trilium exchanges changes with the gateway through a server
  on 127.0.0.1 that only running instances have a token for (`src/collaboration_server.ts`). The shared
  state and the comments are in `DATA_DIR/collaboration.db`. Changes made by someone whose Trilium is stopped, or
  waiting for them, are exchanged when it next starts.
- **Notices about changes:** when others change a shared note, a person gets an email and a notification on the
  bell of Trilium, each at most once an hour and with every note that changed since the last one
  (`src/change_notices.ts`). The first change waits 5 minutes, so that the notice covers the whole edit. People
  turn the emails off on their account page (`users.is_emailed_changes`) and the bell in Trilium's notification
  settings. Without an email server, only the bell tells of changes.
- **Deleting a user** moves their folder to `data/deleted/` instead of erasing it.

- **Two-step sign-in:** after the password, people confirm with an authenticator app (TOTP, reusing
  the `time2fa` library Trilium uses), an emailed 6-digit code (10 minutes, 5 tries, one a minute, five an
  hour), or one of 10 single-use recovery codes. They can ask a browser not to ask again for 30 days.
  Five wrong codes end the attempt. The owner chooses the policy: required for everyone (default),
  administrators only, or optional; people without a method are sent to set one up before their notes
  open. Administrators can reset a member's second factor.
- **Email server:** set by `SMTP_*` variables, or by the owner in Admin, Settings, with a test-email
  button. Fields set by variables show read-only. With email set up, invites and reset links are
  emailed, and people get notices for a new browser, password and 2FA changes, and recovery-code use.
- **Secrets at rest:** authenticator secrets and the saved SMTP password are encrypted with AES-256-GCM
  under `SECRET_KEY`, or a key generated into `DATA_DIR/secret.key`. Passwords, recovery codes, email
  codes and session tokens are stored only as hashes.
- **Usage insights** (`/plus/admin/insights`, admins only): per user, last sign-in and days since, last
  time they used their notes, days active and sign-ins in the last 30 days, failed sign-ins, note count,
  last edit and storage; totals, people flagged inactive 30+ days or never signed in, a daily chart, and a
  CSV download. Activity is counted in memory and saved once a minute.

Gateway pages live under `/plus/`: `setup`, `login`, `2fa`, `2fa/setup`, `account`, `admin`,
`admin/insights`, `admin/scripts`, `admin/settings`, `admin/log`, `shared/<id>` for an invitation to collaborate, and the one-time
`invite/<token>` and `reset/<token>` links. Inside Trilium, the main menu has **Account and security** and
**Organization admin** next to **Log out**.

## Running it

```bash
pnpm install
pnpm server:build          # builds the Trilium server the gateway starts per user
pnpm gateway:start         # http://localhost:8080
pnpm gateway:test
```

The gateway runs its TypeScript directly on Node 22.18 or later (type stripping), so it has no build step.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port the gateway listens on |
| `HOST` | `0.0.0.0` | Address the gateway listens on |
| `DATA_DIR` | `./data` | Holds `gateway.db`, `collaboration.db`, `users/<id>/` and `backups/` |
| `PUBLIC_URL` | from the request | Address used in invite and reset links, e.g. `https://notes.example.org` |
| `COOKIE_SECURE` | `true` when `PUBLIC_URL` is https | Mark cookies Secure |
| `TRUST_PROXY` | `loopback, uniquelocal` | Proxies whose `X-Forwarded-For` is trusted (Express syntax) |
| `MAX_USERS` | `50` | Most accounts allowed, counting disabled accounts and pending invites; `0` for no limit |
| `MFA_POLICY` | set in Admin, Settings (`all`) | `all`, `admins` or `optional`; when set, the settings page can't change it |
| `SMTP_HOST` | | Email server name |
| `SMTP_PORT` | `587`, or `465` with `tls` | Email server port |
| `SMTP_SECURITY` | `starttls` | `starttls`, `tls` or `none` |
| `SMTP_USER` / `SMTP_PASSWORD` | | Email server login, if it needs one |
| `SMTP_FROM` | | From address, e.g. `TriliumPlus <notes@example.org>` |
| `SMTP_STARTTLS` / `SMTP_FORCE_TLS` | | Virtualmin's form of `SMTP_SECURITY`: `false`/`false` none, `true`/`false` STARTTLS, `true`/`true` TLS. Ignored without `SMTP_HOST` |
| `SECRET_KEY` | generated into `DATA_DIR/secret.key` | Encrypts stored secrets: 64 hex characters, or any value of 32 characters or more. Don't change it after setup |
| `INITIAL_ADMIN_EMAIL` / `INITIAL_ADMIN_PASSWORD` | | On an empty install, create the administrator with these instead of waiting for the first visitor |
| `INITIAL_ADMIN_NAME` | `Administrator` | Display name for that administrator |
| `IDLE_MINUTES` | `30` | Stop a user's Trilium after this long without traffic |
| `INSTANCE_START_TIMEOUT` | `90` | Seconds to wait for a user's Trilium to start |
| `SANDBOX_HELPER` | `sandbox/triliumplus-sandbox` | The program that isolates each user's Trilium |
| `TRILIUM_SERVER_MAIN` | `../server/dist/main.mjs` | The Trilium server entry started per user |
| `TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED` | each person decides | `true` turns on backend scripts for everyone, `false` turns them off for everyone. See below |
| `TRILIUM_SECURITY_SQL_CONSOLE_ENABLED` | off | `true` turns on the SQL console in every user's Trilium |

### Isolation of the users

A backend script can do whatever the process that runs it can do, so each user's Trilium runs in a sandbox
(`sandbox/sandbox.c`, started by `src/sandbox.ts`):

- It can write to `DATA_DIR/users/<id>/` only, and read that folder, Trilium's program files and the system's
  libraries. The other users' folders, `gateway.db`, `collaboration.db`, `secret.key` and the environment of other
  processes are out of reach. The limits come from the Linux kernel (Landlock and seccomp), apply to every
  program that a script starts, and can't be lifted by it.
- Every Trilium demands a secret with each request, which only the gateway knows (`apps/server/src/services/instance_guard.ts`).
  A script that connects to the port of another user's Trilium gets the answer 403. Before the gateway sends the
  secret, it makes the Trilium prove that it knows it too.

The gateway tests the sandbox when it starts. If it doesn't work, because the kernel is older than 5.13, has Landlock
turned off, or the container runtime blocks it, Trilium runs as before, but backend scripts and the SQL console stay
off for everyone, whatever the variables say. The admin page and the log give the reason. The sandbox needs no extra
rights for the container. For development, build the helper with `pnpm --filter @triliumplus/gateway sandbox:build`,
which needs a C compiler and its static libraries.

Limits to know of:

- Users share the processor, the memory and the disk, so a script can slow everybody down.
- From Linux 6.7 on, a script can listen on no port but its own. On older kernels it can open other ports.
- A script can use the network, so it can send the notes of its own user elsewhere and reach other servers in the
  network of the host. That is what the check below is for.

### Backend scripts

Backend scripts are off by default. Each person can turn them on for their own notes under **Account and security**,
**Server scripts** (`users.is_scripting`). The owner can forbid that in Admin, Settings. Setting
`TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED` on the gateway decides for everyone instead, and the switches are hidden:
remove the variable to let each person decide. `[Security]` in a user's `config.ini` has no effect.

Before a backend script runs, Trilium checks its code and the code of its modules
(`apps/server/src/services/script_review/`). A script runs at once when nothing is found. Otherwise it is held, and the
code and the findings go to Admin, **Scripts to approve**. The owner and the administrators get an email with the
analysis, at most one every 10 minutes for each person, and the person gets an email with the decision. An approval is
for one person and for the exact code: a script that is changed is checked again. The check applies to everybody,
administrators included.

It looks for access to the server process, other modules, the network and private addresses, code that is put together
while it runs, hidden or unreadable code, tokens and passwords, files, and direct changes to the database.

Frontend scripts run in the browser with the access of the person who is signed in, and are not checked. The exception
is code that another person wrote or changed through collaboration. It is held in either environment, because it would
run with the access of somebody else. A copy that the person makes of such a note counts as their own code.

**The check is a help, not a guarantee.** Code can be written so that no check recognizes what it does. What keeps the
notes of others safe is the isolation. The check protects the notes of the person who runs the script, and depends on
an administrator who reads the code before approving it. An administrator should also be careful with frontend scripts
of others: they run on the same site as the admin pages, with the rights of whoever is signed in.

Custom share templates (`~shareTemplate`) are off, because they are code that the check doesn't see.

### Syncing the desktop app

People connect the Trilium desktop app under **Account and security**, **Desktop app**. Each computer gets an address such
as `https://notes.example.org/plus/sync/<token>` and a setup password, which they enter in the desktop app under **Connect
to an existing server** (`src/desktop_sync.ts`). The owner can turn this off for everyone in Admin, Settings.

- **What it opens:** the address reaches only what syncing needs (`SYNC_ROUTES`), of the Trilium of its owner. No page,
  no other API and no admin page is behind it.
- **It skips two-step sign-in**, so creating it asks for the password of the account and sends an email. The address alone
  opens no notes: the setup password works for 24 hours and ends with the first sync, and after that the desktop app signs
  in with a secret that is stored with the notes. Only hashes of the address and the setup password are stored.
- **Ending it:** disconnecting the computer, changing or resetting the password of the account, and disabling the account
  stop the sync at once. The notes that are already on the computer stay there. A computer that synced before only needs a
  new address, in the desktop app's options under Sync.
- **Same version:** the desktop app and the server must have the same sync version. The page for a new connection links to the
  matching release. After an update of TriliumPlus that changes the sync version, desktop apps stop syncing until they are
  updated too.
- **Notes from the desktop app:** a desktop app takes over the notes of the account. It can't send a notebook that it already
  has, so such notes have to be exported and imported.
- **Memory:** a desktop app syncs once a minute, so the Trilium of its owner keeps running, with about 130 MB, for as long as
  the app is open. Only syncs that send changes count as activity in the usage insights.
- **Scripts:** a script that arrives by sync is checked before it runs on the server, like any other, and code of another
  person stays held. On the computer nothing is checked. Backend scripts are off in the desktop app unless its user turns
  them on.
- **Collaboration:** shared notes are synced too. Changes made in the desktop app reach the others through the server, and
  a change to a note with read access is undone there. Comments are only in the browser.
- **Tested with** the desktop apps of Trilium 0.109.0 for Linux, Windows (x64) and macOS (Intel), and over HTTPS behind Apache
  and Nginx with notes of 12 MB. Not tested: macOS on Apple silicon, Windows on ARM, the mobile apps and use over a longer time.
- **Illustration notes** are shown as code in the desktop app, which doesn't have that note type.

### SQL console

`TRILIUM_SECURITY_SQL_CONSOLE_ENABLED` turns it on for everyone. It reaches the database of its own user only.

## Container image

`Containerfile` builds the Trilium server and the gateway into one image that runs as the `node` user (1000)
and keeps everything in `/data`. The image is based on Google's distroless Node.js 24 image, which holds
Node.js and the libraries it needs but no shell, package manager or npm, so `podman exec -it <name> sh` does
not work; run `podman exec <name> node -e '…'` instead. Build it from the repository root:

```bash
podman build -t docker.io/texasman35/triliumplus:latest -f apps/gateway/Containerfile .
podman run -d -p 8080:8080 -v triliumplus:/data \
  -e PUBLIC_URL=https://notes.example.org \
  -e INITIAL_ADMIN_EMAIL=it@example.org -e INITIAL_ADMIN_PASSWORD='a long passphrase' \
  docker.io/texasman35/triliumplus:latest
```

`container/package.json` and its lockfile pin the gateway's runtime dependencies for the image; a test
fails if they drift from `package.json`.

Before tagging a release, set its version in `package.json`, `container/package.json`,
`container/package-lock.json` and `virtualmin/triliumplus.json`. A test fails if the four differ.

The `triliumplus` GitHub workflow runs the tests on every change here. Pushing a tag such as `plus-v0.1.0`
builds the image and publishes it to `ghcr.io/<owner>/<repo>`, and to `docker.io/texasman35/triliumplus`
when the repository has `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets. Tags start with `plus-` so they
don't start upstream Trilium's own `v*` release workflow.

## Installing on Virtualmin (rootless Podman)

`virtualmin/triliumplus.json` is the application recipe, built the same way as Koha OfflinePlus:

1. Publish the image to Docker Hub as above (Virtualmin pulls from Docker Hub, not ghcr.io).
2. Create a virtual server for the site, e.g. `notes.example.org`, with SSL.
3. In Virtualmin's Podman applications, add `virtualmin/triliumplus.json` as a recipe and install it on that
   server. The form asks for the administrator's email and password (12 characters or more) and,
   optionally, an outgoing mail server for sign-in codes and invites.
4. Sign in at the site with that email and password and set up two-step sign-in.

The recipe passes the site address, a generated `SECRET_KEY` and the mail settings to the container, and keeps
data in the server's `containers/<name>/data` folder (owned by 1000:1000). It needs about 1 GB of free memory:
each signed-in user's Trilium uses about 130 MB and stops after `IDLE_MINUTES`. To change `MAX_USERS` (50), edit
it in the recipe before installing. Mail settings left blank can be entered later in Admin, Settings.
