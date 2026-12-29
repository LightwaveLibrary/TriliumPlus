import { type ChildProcess, spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, createWriteStream, mkdirSync, openSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

import type { Sandbox } from "./sandbox.ts";

/** Carries the secret of an instance with each request, which its Trilium demands. */
export const TOKEN_HEADER = "x-triliumplus-token";
/** Asks whoever listens on a port to prove that it knows the secret, without telling it. */
export const CHALLENGE_HEADER = "x-triliumplus-challenge";

export interface InstanceOptions {
    dataDir: string;
    triliumMain: string;
    idleMinutes: number;
    startTimeoutSeconds: number;
    /** Extra variables for every user's Trilium, such as `TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED`. */
    instanceEnv?: Record<string, string>;
    /** Variables of one user's Trilium, asked for each time it starts. */
    userEnv?: (userId: number) => Promise<Record<string, string>>;
    /** Confines each Trilium to its user's folder. Resolves to nothing where the server can't do that. */
    sandbox?: Promise<Sandbox | undefined>;
    /** The TriliumPlus version, which every user's Trilium shows in its About dialog. */
    version?: string;
    log?: (message: string) => void;
}

interface Instance {
    userId: number;
    /** Unset until a port is chosen. */
    port?: number;
    /** Known to this gateway and to the Trilium it starts, so no other user's script can call that Trilium. */
    token: string;
    /** Settles once the process exists, or could not be created. */
    spawned: Promise<ChildProcess>;
    ready: Promise<InstanceAddress>;
    lastActivity: number;
    openSockets: number;
    /** Set once the instance is being stopped, and resolves when its process has exited. */
    stopped?: Promise<void>;
}

/** The fields the gateway reads of `GET /api/setup/status`. */
interface SetupStatus {
    isInitialized?: boolean;
    /** Whether Trilium is in its setup wizard while the user's notes are still there. */
    hasExistingData?: boolean;
}

/** Where a user's Trilium listens, and the token that it answers to. */
export interface InstanceAddress {
    port: number;
    token: string;
}

export interface InstanceStatus {
    userId: number;
    port?: number;
    lastActivity: number;
    openSockets: number;
}

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
        });
    });
}

function requestJson(port: number, method: string, urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: { "content-type": "application/json", accept: "application/json", ...headers }, timeout: 120_000 }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                let body: unknown = text;
                try { body = text ? JSON.parse(text) : undefined; } catch { /* not JSON */ }
                resolve({ status: res.statusCode ?? 0, body });
            });
        });
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.end(method === "POST" ? "{}" : undefined);
    });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts one Trilium server per user, on a free loopback port, with Trilium's own login turned off.
 * Only the gateway can reach these ports, and it forwards a request only after checking the user's session.
 */
export class InstanceManager {
    private readonly instances = new Map<number, Instance>();
    private sweeper: NodeJS.Timeout | undefined;
    private readonly log: (message: string) => void;
    private readonly options: InstanceOptions;

    constructor(options: InstanceOptions) {
        this.options = options;
        this.log = options.log ?? ((message) => console.log(`[instances] ${message}`));
    }

    userDataDir(userId: number): string {
        return path.join(this.options.dataDir, "users", String(userId));
    }

    startSweeper(intervalMs = 60_000) {
        this.sweeper = setInterval(() => void this.stopIdle(), intervalMs);
        this.sweeper.unref();
    }

    status(): InstanceStatus[] {
        return [...this.instances.values()].map(({ userId, port, lastActivity, openSockets }) => ({ userId, port, lastActivity, openSockets }));
    }

    isRunning(userId: number): boolean {
        return this.instances.has(userId);
    }

    touch(userId: number) {
        const instance = this.instances.get(userId);
        if (instance) instance.lastActivity = Date.now();
    }

    socketOpened(userId: number) {
        const instance = this.instances.get(userId);
        if (instance) instance.openSockets++;
    }

    socketClosed(userId: number) {
        const instance = this.instances.get(userId);
        if (instance) instance.openSockets = Math.max(0, instance.openSockets - 1);
    }

    /** Resolves to the address of the user's running Trilium, starting it first if needed. */
    ensure(userId: number): Promise<InstanceAddress> {
        const existing = this.instances.get(userId);
        if (existing && !existing.stopped) {
            existing.lastActivity = Date.now();
            return existing.ready;
        }
        return this.start(userId, existing?.stopped);
    }

    /**
     * Records the instance before anything is awaited, so that simultaneous requests share one start.
     * Two servers must never have the same data folder open, so `previous`, the stop of the user's
     * earlier instance, is awaited first.
     */
    private start(userId: number, previous?: Promise<void>): Promise<InstanceAddress> {
        const spawned = Promise.resolve(previous).then(() => this.spawnTrilium(instance));
        const ready = spawned
            .then((child) => this.whenReady(instance, child))
            .catch(async (error: unknown) => {
                await this.stopInstance(instance);
                throw error;
            });
        const instance: Instance = { userId, token: randomBytes(32).toString("base64url"), spawned, ready, lastActivity: Date.now(), openSockets: 0 };
        this.instances.set(userId, instance);
        return ready;
    }

    private async whenReady({ userId, port, token }: Instance, child: ChildProcess): Promise<InstanceAddress> {
        if (port === undefined) throw new Error(`Trilium for user ${userId} has no port`);
        const exited = new Promise<never>((_, reject) => {
            child.once("exit", (code, signal) => reject(new Error(`Trilium for user ${userId} exited during start (${signal ?? code})`)));
        });
        exited.catch(() => undefined);
        await Promise.race([this.waitUntilReady(port, token), exited]);
        return { port, token };
    }

    /**
     * Gives the instance a free port that no other instance has. An instance that is still starting
     * does not listen on its port yet, so the system can offer that port again.
     */
    private async assignPort(instance: Instance): Promise<number> {
        for (;;) {
            const port = await freePort();
            if ([...this.instances.values()].some((other) => other.port === port)) continue;
            instance.port = port;
            return port;
        }
    }

    private async spawnTrilium(instance: Instance): Promise<ChildProcess> {
        const { userId } = instance;
        const port = await this.assignPort(instance);
        const dataDir = this.userDataDir(userId);
        mkdirSync(dataDir, { recursive: true });
        const userEnv = await this.options.userEnv?.(userId);
        const temporaryDir = path.join(dataDir, "tmp");
        mkdirSync(temporaryDir, { recursive: true });
        const sandbox = await this.options.sandbox;
        const [command, args] = sandbox?.command([this.options.triliumMain], dataDir, port)
            ?? [process.execPath, [this.options.triliumMain]];
        const logStream = openLog(path.join(dataDir, "instance-console.log"));

        const child = spawn(command, args, {
            cwd: path.dirname(this.options.triliumMain),
            env: {
                PATH: process.env.PATH,
                HOME: dataDir,
                TMPDIR: temporaryDir,
                NODE_ENV: "production",
                TZ: process.env.TZ,
                LANG: process.env.LANG,
                ...this.options.instanceEnv,
                TRILIUM_DATA_DIR: dataDir,
                TRILIUM_NETWORK_HOST: "127.0.0.1",
                TRILIUM_NETWORK_PORT: String(port),
                TRILIUM_NETWORK_TRUSTEDREVERSEPROXY: "loopback",
                TRILIUM_GENERAL_NOAUTHENTICATION: "true",
                // Every user's Trilium listens on loopback without a login, so a webhook or an
                // email channel of one user must not reach a local address.
                TRILIUM_NOTIFICATIONS_ALLOW_LOCAL_NETWORK_WEBHOOKS: "false",
                // Trilium's own releases are not TriliumPlus updates, and users can't install them.
                TRILIUM_UPDATE_CHECK: "false",
                TRILIUMPLUS_VERSION: this.options.version,
                TRILIUMPLUS_INSTANCE_TOKEN: instance.token,
                ...userEnv
            },
            stdio: ["ignore", "pipe", "pipe"]
        });
        child.stdout?.pipe(logStream);
        child.stderr?.pipe(logStream);

        this.log(`starting Trilium for user ${userId} on port ${port}`);

        child.once("exit", (code, signal) => {
            this.forget(instance);
            logStream.end();
            this.log(`Trilium for user ${userId} exited (${signal ?? code})`);
        });
        return child;
    }

    private async waitUntilReady(port: number, token: string): Promise<void> {
        const headers = { [TOKEN_HEADER]: token };
        const deadline = Date.now() + this.options.startTimeoutSeconds * 1000;
        let status: SetupStatus | undefined;
        while (Date.now() < deadline) {
            try {
                await proveIdentity(port, token);
                const res = await requestJson(port, "GET", "/api/setup/status", headers);
                if (res.status === 200) {
                    status = res.body as SetupStatus;
                    break;
                }
            } catch { /* not listening yet */ }
            await sleep(250);
        }
        if (!status) throw new Error(`Trilium did not answer on port ${port} within ${this.options.startTimeoutSeconds}s`);
        if (status.isInitialized) return;

        // After "start over" in Trilium's options, it waits in its setup wizard with the notes still in
        // place. Creating a database then erases them, so the existing one is reopened instead.
        // Otherwise this is a new user, who gets an empty knowledge base without the demo notes.
        const action = status.hasExistingData ? "existing/keep" : "new-document?skipDemoDb";
        const opened = await requestJson(port, "POST", `/api/setup/${action}`, headers);
        if (opened.status >= 400) throw new Error(`Opening the database failed with HTTP ${opened.status}`);
        while (Date.now() < deadline) {
            const res = await requestJson(port, "GET", "/api/setup/status", headers);
            if ((res.body as { isInitialized?: boolean })?.isInitialized) return;
            await sleep(250);
        }
        throw new Error("Trilium did not finish opening the database in time");
    }

    async stop(userId: number): Promise<void> {
        const instance = this.instances.get(userId);
        if (instance) await this.stopInstance(instance);
    }

    private stopInstance(instance: Instance): Promise<void> {
        instance.stopped ??= this.terminate(instance);
        return instance.stopped;
    }

    private async terminate(instance: Instance): Promise<void> {
        const child = await instance.spawned.catch(() => undefined);
        if (child && child.exitCode === null && child.signalCode === null) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
                child.once("exit", () => {
                    clearTimeout(timer);
                    resolve();
                });
                child.kill("SIGTERM");
            });
        }
        this.forget(instance);
    }

    /** Removes the instance, unless a newer one of the same user has taken its place. */
    private forget(instance: Instance) {
        if (this.instances.get(instance.userId) === instance) this.instances.delete(instance.userId);
    }

    async stopIdle(now = Date.now()) {
        const limit = this.options.idleMinutes * 60_000;
        const idle = [...this.instances.values()].filter((instance) => !instance.stopped && now - instance.lastActivity >= limit);
        for (const instance of idle) {
            this.log(`stopping idle Trilium for user ${instance.userId}`);
            await this.stop(instance.userId);
        }
    }

    async stopAll() {
        if (this.sweeper) clearInterval(this.sweeper);
        await Promise.all([...this.instances.keys()].map((userId) => this.stop(userId)));
    }
}

/**
 * Opens the log in a user's folder. A script of the user can replace the file by a link, which must not
 * lead the gateway to write elsewhere.
 */
function openLog(file: string) {
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
    let descriptor: number;
    try {
        descriptor = openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    } catch {
        descriptor = openSync("/dev/null", "w");
    }
    const stream = createWriteStream(file, { fd: descriptor });
    stream.on("error", (error) => console.error(`[instances] could not write ${file}:`, error));
    return stream;
}

/**
 * Checks that the process on `port` is the Trilium that was started with `token`, before the token is sent
 * to it. Another user's script could have taken the port in the meantime.
 */
async function proveIdentity(port: number, token: string): Promise<void> {
    const challenge = randomBytes(24).toString("base64url");
    const { body } = await requestJson(port, "GET", "/", { [CHALLENGE_HEADER]: challenge });
    const proof = Buffer.from(String((body as { proof?: unknown } | undefined)?.proof));
    const expected = Buffer.from(createHmac("sha256", token).update(challenge).digest("base64url"));
    if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) throw new Error(`An unknown process answered on port ${port}`);
}
