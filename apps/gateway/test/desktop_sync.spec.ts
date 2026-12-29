import { mkdtempSync, rmSync } from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createGateway, type Gateway } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { isSyncRoute, MAX_SYNC_CONNECTIONS } from "../src/desktop_sync.ts";
import { Client } from "./helpers.ts";

const FAKE_TRILIUM = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-trilium.mjs");
const PASSWORD = "correct-horse-battery";
const PUBLIC_URL = "https://notes.example.org";

let dataDir: string;
let gateway: Gateway;
let base: string;
let owner: Client;
const mails: { to: string; subject: string; text: string }[] = [];

/** What a desktop app sends, which has no cookies of the gateway. */
const desktop = (address: string, route: string, init: RequestInit = {}) =>
    fetch(`${address.replace(PUBLIC_URL, base)}${route}`, { redirect: "manual", ...init });
const credentials = (password: string) => ({ headers: { "trilium-cred": Buffer.from(`dummy:${password}`).toString("base64") } });
const login = (address: string, headers = {}) => desktop(address, "/api/login/sync", { method: "POST", headers });
const accountPage = async () => (await owner.get("/plus/account")).text();

async function connect(name = "Laptop") {
    const html = await (await owner.submit("/plus/account", "/plus/account/sync", { name, current: PASSWORD })).text();
    const [address, password] = [...html.matchAll(/<code class="link">([^<]+)<\/code>/g)].map(([, secret]) => secret);
    expect(password, html.slice(0, 500)).toBeTruthy();
    return { address, password };
}

beforeEach(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "tplus-sync-"));
    mails.length = 0;
    gateway = createGateway(loadConfig({ DATA_DIR: dataDir, TRILIUM_SERVER_MAIN: FAKE_TRILIUM, SANDBOX_HELPER: "/none", PUBLIC_URL, COOKIE_SECURE: "false" }), {
        env: { MFA_POLICY: "optional", SMTP_HOST: "mail.example.org", SMTP_FROM: "notes@example.org" },
        sendMail: async (_settings, mail) => { mails.push(mail); }
    });
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(gateway.server.address() as net.AddressInfo).port}`;
    owner = new Client(base);
    await owner.submit("/plus/setup", "/plus/setup", { name: "Olivia", email: "owner@example.org", password: PASSWORD, confirm: PASSWORD });
});

afterEach(async () => {
    await gateway.close();
    rmSync(dataDir, { recursive: true, force: true });
});

describe("desktop sync", () => {
    it("sets up one desktop app with the address and the password of its connection", async () => {
        const { address, password } = await connect();
        expect(address).toMatch(/^https:\/\/notes\.example\.org\/plus\/sync\/[\w-]{43}$/);
        expect(await accountPage()).toContain("waiting for the first sync");
        expect(mails.at(-1)?.subject).toContain("desktop app added");

        const wrong = await desktop(address, "/api/setup/sync-seed", credentials("wrong"));
        expect([wrong.status, await wrong.text()]).toEqual([401, "Incorrect password"]);
        expect((await desktop(address, "/api/setup/sync-seed")).status).toBe(401);

        const seed = await (await desktop(address, "/api/setup/sync-seed", credentials(password))).json();
        expect(seed).toMatchObject({ path: "/api/setup/sync-seed", sync: "1", dataDir: path.join(dataDir, "users", "1") });

        // The password still works after a setup that failed, and ends with the first sign-in to sync.
        expect((await login(address, { "x-fake-refuse": "1" })).status).toBe(400);
        expect((await desktop(address, "/api/setup/sync-seed", credentials(password))).status).toBe(200);
        expect((await login(address)).status).toBe(200);
        expect((await desktop(address, "/api/setup/sync-seed", credentials(password))).status).toBe(401);
        expect(await accountPage()).not.toContain("waiting for the first sync");
        expect(gateway.db.listAudit().map(({ action }) => action)).toEqual(expect.arrayContaining(["desktop-added", "desktop-setup-failed", "desktop-connected"]));
    });

    it("refuses an expired setup password, and too many wrong ones", async () => {
        const { address, password } = await connect();
        gateway.db.db.prepare("UPDATE sync_connections SET setup_expires_at = 1").run();
        for (let i = 0; i < 10; i++) expect((await desktop(address, "/api/setup/sync-seed", credentials(password))).status).toBe(401);
        expect((await desktop(address, "/api/setup/sync-seed", credentials(password))).status).toBe(429);
        expect(await accountPage()).toContain("its setup password expired");
    });

    it("forwards only what syncs, and marks it", async () => {
        const { address } = await connect();
        const forwarded = await (await desktop(address, "/api/sync/changed?instanceId=a", { headers: { "x-triliumplus-sync": "0", cookie: "trilium.sid=x; tplus_sid=y" } })).json();
        expect(forwarded).toMatchObject({ path: "/api/sync/changed?instanceId=a", sync: "1", cookie: "trilium.sid=x" });
        expect(await (await owner.get("/api/sync/changed")).json()).toMatchObject({ sync: null });

        for (const route of ["/", "/api/notes/root", "/api/setup/status/", "/api/setup/../notes/root", "/api/setup%2fstatus", "/etapi/notes", "/plus/admin"]) {
            const refused = await desktop(address, route, { headers: { cookie: [...owner.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } });
            expect(refused.status, route).not.toBe(200);
        }
        expect(["PUT /api/sync/blobs/a1", "GET /api/sync/blobs/a1", "POST /api/sync/queue-sector/notes/a"].every(isSyncRoute)).toBe(true);
        expect(["DELETE /api/sync/blobs/a1", "GET /api/sync/blobs/a/b", "POST /api/sync/now", "POST /api/sync/force-full-sync", "POST /api/setup/sync-seed"].some(isSyncRoute)).toBe(false);
    });

    it("counts only the changes of a desktop app as activity", async () => {
        const { address } = await connect();
        const requests = () => {
            gateway.usage.flush();
            return gateway.db.activitySummary().get(1)?.requests_30;
        };
        const before = requests();
        await login(address);
        await desktop(address, "/api/sync/changed");
        expect(requests()).toBe(before);
        await desktop(address, "/api/sync/update", { method: "PUT", body: "{}" });
        expect(requests()).toBe((before ?? 0) + 1);
    });

    it("ends a connection when it is removed, the password changes or the account is disabled", async () => {
        const [removed, kept] = [await connect("Old"), await connect("Laptop")];
        const status = async ({ address }: { address: string }) => (await desktop(address, "/api/setup/status")).status;
        expect([await status(removed), await status(kept)]).toEqual([200, 200]);

        await owner.submit("/plus/account", "/plus/account/sync/1/disconnect", {});
        expect([await status(removed), await status(kept)]).toEqual([403, 200]);

        gateway.db.setUserStatus(1, "disabled");
        expect(await status(kept)).toBe(403);
        gateway.db.setUserStatus(1, "active");
        expect(await status(kept)).toBe(200);

        const next = "plum-river-lantern-42";
        const changed = await owner.submit("/plus/account", "/plus/account/password", { current: PASSWORD, password: next, confirm: next });
        expect(changed.headers.get("location")).toBe("/plus/account?ok=password-sync");
        expect(await status(kept)).toBe(403);
    });

    it("needs the password of the account, and has a limit", async () => {
        const add = async (form: Record<string, string>) => (await owner.submit("/plus/account", "/plus/account/sync", form)).status;
        expect(await add({ name: "Laptop", current: "wrong" })).toBe(400);
        expect(await add({ name: " ", current: PASSWORD })).toBe(400);
        expect(gateway.db.listSyncConnections(1)).toEqual([]);
        for (let i = 0; i < MAX_SYNC_CONNECTIONS; i++) gateway.db.createSyncConnection(1, `${i}`, "p", 1);
        expect(await add({ name: "Laptop", current: PASSWORD })).toBe(409);
        expect(await accountPage()).not.toContain("Connect a desktop app");
    });

    it("limits the guesses of the account password, across the forms that ask for it", async () => {
        const wrong = { name: "Laptop", current: "wrong" };
        for (let i = 0; i < 9; i++) expect((await owner.submit("/plus/account", "/plus/account/sync", wrong)).status).toBe(400);
        expect(await (await owner.submit("/plus/account", "/plus/account/password", wrong)).text()).toContain("is not right");

        const right = { name: "Laptop", current: PASSWORD, password: "another-long-password", confirm: "another-long-password" };
        for (const form of ["sync", "password", "2fa/totp/remove"]) {
            expect(await (await owner.submit("/plus/account", `/plus/account/${form}`, right)).text(), form).toContain("Too many attempts");
        }
        expect(gateway.db.listSyncConnections(1)).toHaveLength(0);
        // The sign-in counts on its own, so that a stolen session can't lock the person out.
        expect((await new Client(base).submit("/plus/login", "/plus/login", { email: "owner@example.org", password: PASSWORD })).status).toBe(303);
    });

    it("lets only the owner of a connection remove it", async () => {
        await connect();
        gateway.db.deleteSyncConnection(1, 2);
        expect(gateway.db.listSyncConnections(1)).toHaveLength(1);
    });

    it("stops for everyone when the owner turns it off, and goes on when it is back on", async () => {
        const { address } = await connect();
        await owner.submit("/plus/admin/settings", "/plus/admin/settings/sync", {});
        const refused = await desktop(address, "/api/setup/status");
        expect([refused.status, await refused.text()]).toEqual([403, "The administrator of TriliumPlus turned off sync with desktop apps."]);
        expect(await accountPage()).toContain("turned it off for everyone");
        expect((await owner.submit("/plus/account", "/plus/account/sync", { name: "Laptop", current: PASSWORD })).status).toBe(403);
        await owner.submit("/plus/admin/settings", "/plus/admin/settings/sync", { allowed: "1" });
        expect((await desktop(address, "/api/setup/status")).status).toBe(200);
    });
});
