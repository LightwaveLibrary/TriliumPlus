import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createGateway, type Gateway } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import type { MailMessage } from "../src/mailer.ts";
import type { Sandbox } from "../src/sandbox.ts";
import { Client } from "./helpers.ts";

const FAKE_TRILIUM = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-trilium.mjs");
const OWNER = { name: "Olivia Owner", email: "owner@example.org", password: "correct-horse-battery" };
const MEMBER = { name: "Max Member", email: "max@example.org", password: "plum-river-lantern-42" };
const HASH = "a".repeat(64);
const SUBMISSION = {
    hash: HASH, env: "backend", title: "Send <results>",
    sources: [{ title: "Send <results>", code: "const a = 1;\nfetch('https://example.com/<b>');" }],
    findings: [{ severity: "medium", message: "Sends data over the network.", note: "Send <results>", line: 2, excerpt: "fetch('https://example.com/<b>');" }]
};

/** Stands in for a server that can isolate. `sandbox.spec.ts` covers the real one. */
const ISOLATED = Promise.resolve({ command: (args: string[]) => [process.execPath, args] } as unknown as Sandbox);

let dataDir: string;
let gateway: Gateway;
let base: string;
let sent: MailMessage[];
let now: number;

async function start(env: Record<string, string> = {}, sandbox: Promise<Sandbox> | null = ISOLATED) {
    gateway = createGateway(
        loadConfig({ DATA_DIR: dataDir, TRILIUM_SERVER_MAIN: FAKE_TRILIUM, SANDBOX_HELPER: "/none", INSTANCE_START_TIMEOUT: "20", ...env }),
        {
            env: { MFA_POLICY: "optional", SMTP_HOST: "mail.example.org", SMTP_FROM: "notes@example.org" },
            sendMail: async (_settings, message) => { sent.push(message); },
            now: () => now,
            sandbox: sandbox ?? undefined
        });
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(gateway.server.address() as net.AddressInfo).port}`;
}

async function signIn({ email, password }: { email: string; password: string }) {
    const client = new Client(base);
    expect((await client.submit("/plus/login", "/plus/login", { email, password })).status).toBe(303);
    return client;
}

async function addPeople() {
    const owner = new Client(base);
    await owner.submit("/plus/setup", "/plus/setup", { ...OWNER, confirm: OWNER.password });
    const html = await (await owner.submit("/plus/admin", "/plus/admin/invites", { email: MEMBER.email, role: "member" })).text();
    const invite = new URL(/<code class="link">([^<]+)<\/code>/.exec(html)?.[1] ?? "").pathname;
    const member = new Client(base);
    await member.submit(invite, invite, { name: MEMBER.name, password: MEMBER.password, confirm: MEMBER.password });
    sent = [];
    return { owner, member };
}

/** What the person's Trilium was started with. */
async function echo(client: Client) {
    return await (await client.get("/api/x", "application/json")).json() as Record<string, string>;
}

/** Calls the gateway as the Trilium of the person does. */
async function hub(client: Client) {
    const { collaborationUrl, collaborationToken } = await echo(client);
    return async (method: string, urlPath: string, body?: unknown) => {
        const res = await fetch(collaborationUrl + urlPath, {
            method, body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${collaborationToken}`, "content-type": "application/json" }
        });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
}

beforeEach(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "tplus-scripts-"));
    sent = [];
    now = 1_000_000_000_000;
});

afterEach(async () => {
    await gateway.close();
    rmSync(dataDir, { recursive: true, force: true });
});

describe("the switch for server scripts", () => {
    it("is off at first, and turns scripts on for the person alone", async () => {
        await start();
        const { owner, member } = await addPeople();
        expect(await echo(member)).toMatchObject({ scripting: "false", sqlConsole: "false" });

        expect((await member.submit("/plus/account", "/plus/account/scripts", { scripts: "1" })).headers.get("location")).toBe("/plus/account?ok=scripts-on");
        expect(await echo(member)).toMatchObject({ scripting: "true", sqlConsole: "false" });
        expect((await echo(owner)).scripting).toBe("false");

        await member.submit("/plus/account", "/plus/account/scripts", {});
        expect((await echo(member)).scripting).toBe("false");
    });

    it("follows the owner's setting, which only the owner changes", async () => {
        await start();
        const { owner, member } = await addPeople();
        await member.submit("/plus/account", "/plus/account/scripts", { scripts: "1" });
        expect((await member.submit("/plus/account", "/plus/admin/settings/scripts", {})).status).toBe(403);
        expect((await echo(member)).scripting).toBe("true");

        await owner.submit("/plus/admin/settings", "/plus/admin/settings/scripts", {});
        expect((await echo(member)).scripting).toBe("false");
        expect(await (await member.get("/plus/account")).text()).toContain("turned them off for everyone");

        await owner.submit("/plus/admin/settings", "/plus/admin/settings/scripts", { allowed: "1" });
        expect((await echo(member)).scripting).toBe("true");
    });

    it("gives way to the variable of the server", async () => {
        await start({ TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED: "true", TRILIUM_SECURITY_SQL_CONSOLE_ENABLED: "true" });
        const { member } = await addPeople();
        expect(await echo(member)).toMatchObject({ scripting: "true", sqlConsole: "true" });
        await member.submit("/plus/account", "/plus/account/scripts", {});
        expect((await echo(member)).scripting).toBe("true");
        expect(await (await member.get("/plus/account")).text()).toContain("on for everyone");
    });

    it("stays off where the Triliums can't be isolated, whatever else is set", async () => {
        await start({ TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED: "true", TRILIUM_SECURITY_SQL_CONSOLE_ENABLED: "true" }, null);
        const { owner, member } = await addPeople();
        await member.submit("/plus/account", "/plus/account/scripts", { scripts: "1" });
        expect(await echo(member)).toMatchObject({ scripting: "false", sqlConsole: "false" });
        const reason = "The isolation helper is missing at /none.";
        expect(await (await owner.get("/plus/admin")).text()).toContain(reason);
        expect(await (await owner.get("/plus/admin/settings")).text()).toContain(reason);
    });
});

describe("the approval of scripts", () => {
    it("emails the report, shows the code to administrators, and hands on the decision", async () => {
        await start({ PUBLIC_URL: "https://notes.example.org" });
        const { owner, member } = await addPeople();
        const call = await hub(member);
        expect(await call("POST", "/scripts", SUBMISSION)).toEqual({ status: 200, body: { status: "pending" } });
        expect((await call("POST", "/scripts", SUBMISSION)).body.status).toBe("pending");

        await gateway.scriptReviews.check();
        expect(sent).toEqual([]);
        now += 60_000;
        await gateway.scriptReviews.check();
        await gateway.scriptReviews.check();
        expect(sent).toHaveLength(1);
        expect(sent[0].to).toBe(OWNER.email);
        expect(sent[0].subject).toBe("TriliumPlus: a script of Max Member needs your approval");
        for (const text of ["Send <results>", "[medium] Sends data over the network.", "line 2: fetch('https://example.com/<b>');", "https://notes.example.org/plus/admin/scripts/1"]) expect(sent[0].text).toContain(text);

        expect((await member.get("/plus/admin/scripts/1")).status).toBe(403);
        expect(await (await owner.get("/plus/admin")).text()).toContain("A script waits for approval");
        const page = await (await owner.get("/plus/admin/scripts/1")).text();
        expect(page).toContain(`<span class="found">fetch(&#39;https://example.com/&lt;b&gt;&#39;);</span>`);
        expect(page).not.toContain("<results>");

        const { version } = (await call("GET", "/state")).body;
        const waiting = call("GET", `/wait?version=${version}`);
        await owner.submit("/plus/admin/scripts/1", "/plus/admin/scripts/1", { answer: "approved" });
        expect((await waiting).body.version).not.toBe(version);
        expect((await call("GET", "/scripts")).body).toEqual({ decisions: { [HASH]: "approved" } });
        expect(sent.at(-1)).toMatchObject({ to: MEMBER.email, subject: `TriliumPlus: your script "Send <results>" was approved` });

        // An approval is for one person.
        expect((await (await hub(owner))("GET", "/scripts")).body).toEqual({ decisions: {} });
        await owner.submit("/plus/admin/scripts/1", "/plus/admin/scripts/1", { answer: "declined" });
        expect((await call("POST", "/scripts", SUBMISSION)).body.status).toBe("declined");
    });

    it("keeps members from deciding, and refuses a bad report", async () => {
        await start();
        const { member } = await addPeople();
        const call = await hub(member);
        await call("POST", "/scripts", SUBMISSION);
        expect((await member.submit("/plus/account", "/plus/admin/scripts/1", { answer: "approved" })).status).toBe(403);
        expect((await call("GET", "/scripts")).body).toEqual({ decisions: { [HASH]: "pending" } });
        expect((await call("POST", "/scripts", { ...SUBMISSION, hash: "x" })).status).toBe(400);
        expect((await call("POST", "/scripts", { ...SUBMISSION, hash: "b".repeat(64), sources: [{ title: "x", code: "x".repeat(2_000_001) }] })).status).toBe(413);
    });
});

describe("the address of a user's Trilium", () => {
    it("answers only the gateway, which keeps the token out of reach of the browser", async () => {
        await start();
        const { member } = await addPeople();
        await echo(member);
        const port = gateway.instances.status()[0].port;
        expect((await fetch(`http://127.0.0.1:${port}/api/x`)).status).toBe(403);
        // The browser can't pose as the gateway that asks for the proof.
        const res = await member.request("/api/x", { headers: { accept: "application/json", "x-triliumplus-challenge": "nonce" } });
        expect(await res.json()).toHaveProperty("path", "/api/x");
    });

    it("isn't used when another process answers there", async () => {
        const main = path.join(dataDir, "impostor.mjs");
        writeFileSync(main, `import http from "node:http";
            http.createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ proof: "x", isInitialized: true })); })
                .listen(Number(process.env.TRILIUM_NETWORK_PORT), "127.0.0.1");`);
        await start({ TRILIUM_SERVER_MAIN: main, INSTANCE_START_TIMEOUT: "1" });
        await expect(gateway.instances.ensure(5)).rejects.toThrow("did not answer");
    });
});
