import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InstanceManager } from "../src/instances.ts";

const FAKE_TRILIUM = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-trilium.mjs");

let dataDir: string;
let instances: InstanceManager;

/** The starts and stops of a user's Trilium, in order, as `fake-trilium.mjs` records them. */
function runs(userId: number) {
    const lines = readFileSync(path.join(instances.userDataDir(userId), "runs.txt"), "utf8").trim().split("\n");
    return lines.map((line) => {
        const [event, pid] = line.split(" ");
        return { event, pid: Number(pid) };
    });
}

function isAlive(pid: number) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), "tplus-instances-"));
    instances = new InstanceManager({
        dataDir,
        triliumMain: FAKE_TRILIUM,
        idleMinutes: 30,
        startTimeoutSeconds: 20,
        instanceEnv: { FAKE_STOP_DELAY: "500" },
        log: () => undefined
    });
});

afterEach(async () => {
    vi.restoreAllMocks();
    await instances.stopAll();
    rmSync(dataDir, { recursive: true, force: true });
});

describe("one Trilium per user", () => {
    it("starts a single server for simultaneous requests, and leaves none running after stopAll()", async () => {
        const ports = await Promise.all([instances.ensure(2), instances.ensure(2), instances.ensure(2)]);
        expect(new Set(ports).size).toBe(1);
        const started = runs(2);
        expect(started.map((run) => run.event)).toEqual(["start"]);

        await instances.stopAll();
        expect(started.filter((run) => isAlive(run.pid))).toEqual([]);
        expect(instances.isRunning(2)).toBe(false);
    });

    it("waits for a stopping server to exit before it starts the next one", async () => {
        await instances.ensure(2);
        const stopped = instances.stop(2);
        await Promise.all([instances.ensure(2), instances.ensure(2), stopped]);
        expect(runs(2).map((run) => run.event)).toEqual(["start", "stop", "start"]);
        expect(instances.isRunning(2)).toBe(true);
    });

    it("stops a server that is still being started", async () => {
        const starting = instances.ensure(2).then(() => "started", () => "stopped");
        await instances.stop(2);
        expect(instances.isRunning(2)).toBe(false);
        expect(await starting).toBe("stopped");

        await instances.ensure(2);
        expect(runs(2).filter((run) => isAlive(run.pid))).toHaveLength(1);
    });

    it("starts again after a start that failed", async () => {
        vi.spyOn(net, "createServer").mockImplementationOnce(() => { throw new Error("no sockets left"); });
        await expect(instances.ensure(2)).rejects.toThrow("no sockets left");
        expect(instances.isRunning(2)).toBe(false);
        await instances.ensure(2);
        expect(runs(2)).toHaveLength(1);
    });

    it("never gives two users the same port", async () => {
        const createServer = net.createServer.bind(net);
        let taken: net.AddressInfo | undefined;
        let probes = 0;
        vi.spyOn(net, "createServer").mockImplementation(() => {
            const server = createServer();
            const address = server.address.bind(server);
            // The system offers the first port again to the second probe.
            const repeat = ++probes <= 2;
            server.address = () => repeat ? taken ??= address() as net.AddressInfo : address();
            return server;
        });
        const [first, second] = await Promise.all([instances.ensure(2), instances.ensure(3)]);
        expect(probes).toBe(3);
        expect(second).not.toBe(first);
    });
});
