import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Sandbox } from "../src/sandbox.ts";

const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), "../sandbox/sandbox.c");
const work = mkdtempSync(path.join(tmpdir(), "tplus-sandbox-"));
const helper = path.join(work, "bin/helper");
const main = path.join(work, "app/main.mjs");

/** Needs a C compiler and a kernel with Landlock, which the runners of CI have. */
function canIsolate() {
    if (process.platform !== "linux") return false;
    mkdirSync(path.dirname(helper));
    if (spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-static", "-o", helper, SOURCE]).status !== 0) return false;
    return spawnSync(helper, ["--probe"]).status === 0;
}
const isSupported = canIsolate();

afterAll(() => rmSync(work, { recursive: true, force: true }));

it("has what it takes to test the isolation in CI", () => {
    expect(isSupported || !process.env.CI).toBe(true);
});

describe.runIf(isSupported)("the isolation of a user's Trilium", () => {
    const data = path.join(work, "data"), own = path.join(data, "users/1"), other = path.join(data, "users/2");
    let sandbox: Sandbox;

    beforeAll(async () => {
        for (const dir of [own, other, path.dirname(main)]) mkdirSync(dir, { recursive: true });
        writeFileSync(main, `import manifest from "../package.json" with { type: "json" };\nconsole.log(manifest.version);\n`);
        writeFileSync(path.join(work, "package.json"), JSON.stringify({ version: "9.9.9" }));
        writeFileSync(path.join(other, "document.db"), "notes of somebody else");
        writeFileSync(path.join(data, "secret.key"), "key");
        sandbox = await Sandbox.create({ helper, dataDir: data, triliumMain: main });
    });

    /** Runs code as the script of user 1 and returns what each attempt gave: `ok`, or the code of the error. */
    function attempt(attempts: Record<string, string>, port = 1): Record<string, string> {
        const code = `const fs = require("fs"), cp = require("child_process"), net = require("net"), results = {};
            const other = ${JSON.stringify(other)}, own = ${JSON.stringify(own)}, data = ${JSON.stringify(data)}, parent = ${process.pid};
            const listen = (port) => new Promise((resolve, reject) => { const s = net.createServer().once("error", reject).listen(port, "127.0.0.1", () => { s.close(); resolve(); }); });
            (async () => {
                for (const [name, run] of Object.entries({ ${Object.entries(attempts).map(([name, run]) => `${JSON.stringify(name)}: async () => { ${run} }`).join(", ")} })) {
                    try { await run(); results[name] = "ok"; } catch (e) { results[name] = e.code ?? String(e); }
                }
                console.log(JSON.stringify(results));
            })();`;
        const [command, args] = sandbox.command(["-e", code], own, port);
        return JSON.parse(execFileSync(command, args, { cwd: work, encoding: "utf8" })) as Record<string, string>;
    }

    it("keeps a script out of everything of other people and of the gateway", () => {
        const results = attempt({
            read: `fs.readFileSync(other + "/document.db")`,
            list: `fs.readdirSync(data)`,
            key: `fs.readFileSync(data + "/secret.key")`,
            write: `fs.writeFileSync(other + "/document.db", "x")`,
            append: `fs.appendFileSync(other + "/document.db", "x")`,
            truncate: `fs.truncateSync(other + "/document.db")`,
            remove: `fs.unlinkSync(other + "/document.db")`,
            move: `fs.renameSync(other + "/document.db", own + "/x")`,
            hardLink: `fs.linkSync(other + "/document.db", own + "/x")`,
            symlink: `fs.symlinkSync(other + "/document.db", own + "/link"); fs.readFileSync(own + "/link")`,
            environment: `fs.readFileSync("/proc/" + parent + "/environ")`,
            memory: `fs.openSync("/proc/" + parent + "/mem", "r+")`,
            root: `fs.readdirSync("/proc/" + parent + "/root" + data)`,
            signal: `process.kill(parent, 0)`,
            childProcess: `cp.execFileSync(process.execPath, ["-e", "require('fs').readFileSync(process.argv[1])", other + "/document.db"], { stdio: "ignore" })`
        });
        for (const [name, result] of Object.entries(results)) expect(result, name).not.toBe("ok");
        expect(readFileSync(path.join(other, "document.db"), "utf8")).toBe("notes of somebody else");
        expect(Object.keys(results)).toHaveLength(15);
    });

    it("leaves a Trilium what it needs", async () => {
        const port = await new Promise<number>((resolve) => {
            const server = net.createServer().listen(0, "127.0.0.1", () => {
                const address = server.address() as net.AddressInfo;
                server.close(() => resolve(address.port));
            });
        });
        expect(attempt({
            write: `fs.writeFileSync(own + "/document.db", "x"); fs.renameSync(own + "/document.db", own + "/y"); fs.unlinkSync(own + "/y")`,
            program: `fs.readFileSync(${JSON.stringify(main)})`,
            random: `require("crypto").randomBytes(8)`,
            port: `await listen(${port})`,
            childProcess: `cp.execFileSync(process.execPath, ["-e", ""])`,
            stopChild: `const child = cp.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]); await new Promise((resolve) => child.once("spawn", resolve)); child.kill(); await new Promise((resolve) => child.once("exit", resolve))`
        }, port)).toEqual({ write: "ok", program: "ok", random: "ok", port: "ok", childProcess: "ok", stopChild: "ok" });
    });

    it("starts a program that belongs to the package in the folder above it", () => {
        // The container image and the repository keep the `package.json` of Trilium there.
        const [command, args] = sandbox.command([main], own, 1);
        expect(execFileSync(command, args, { cwd: work, encoding: "utf8" })).toBe("9.9.9\n");
    });

    it("lets the gateway stop it", async () => {
        const [command, args] = sandbox.command(["-e", "console.log('up'); setTimeout(() => {}, 60000)"], own, 1);
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
        await new Promise((resolve) => child.stdout.once("data", resolve));
        child.kill("SIGTERM");
        expect(await new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)))).toBe("SIGTERM");
    });

    it("refuses a setup that would not protect anything", async () => {
        await expect(Sandbox.create({ helper: "/none", dataDir: data, triliumMain: main })).rejects.toThrow("missing");
        await expect(Sandbox.create({ helper, dataDir: data, triliumMain: path.join(data, "secret.key") })).rejects.toThrow("inside");
        const fake = path.join(work, "bin/fake");
        writeFileSync(fake, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
        await expect(Sandbox.create({ helper: fake, dataDir: data, triliumMain: main })).rejects.toThrow("doesn't enforce");
        expect(existsSync(path.join(data, "secret.key"))).toBe(true);
    });
});
