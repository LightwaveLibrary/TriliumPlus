import { mkdtempSync, rmSync } from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createGateway, type Gateway } from "../src/app.ts";
import type { Change, Comment, Person, ShareView } from "../src/collaboration.ts";
import { loadConfig } from "../src/config.ts";
import type { User } from "../src/db.ts";
import type { MailMessage } from "../src/mailer.ts";
import { hashPassword } from "../src/passwords.ts";
import { Client } from "./helpers.ts";

const FAKE_TRILIUM = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-trilium.mjs");
const PASSWORD = "plum-river-lantern-42";

let dataDir: string;
let gateway: Gateway;
let base: string;
let sent: MailMessage[];
let ana: User;
let ben: User;
let cleo: User;

beforeEach(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "tplus-collab-"));
    sent = [];
    gateway = createGateway(loadConfig({ DATA_DIR: dataDir, TRILIUM_SERVER_MAIN: FAKE_TRILIUM, INSTANCE_START_TIMEOUT: "20" }), {
        env: { MFA_POLICY: "optional", SMTP_HOST: "mail.example.org", SMTP_FROM: "notes@example.org" },
        sendMail: async (_settings, message) => { sent.push(message); }
    });
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(gateway.server.address() as net.AddressInfo).port}`;
    const hash = await hashPassword(PASSWORD);
    ana = gateway.db.createUser("ana@example.org", "Ana", "owner", hash);
    ben = gateway.db.createUser("ben@example.org", "Ben", "member", hash);
    cleo = gateway.db.createUser("cleo@example.org", "Cleo", "member", hash);
});

afterEach(async () => {
    await gateway.close();
    rmSync(dataDir, { recursive: true, force: true });
});

/** Speaks to the collaboration address the way a user's Trilium does. */
async function connect(user: User) {
    const env = await gateway.collaborationServer.instanceEnv(user.id);
    return async <T = Record<string, unknown>>(method: string, urlPath: string, body?: unknown) => {
        const res = await fetch(env.TRILIUM_COLLABORATION_URL + urlPath, {
            method,
            headers: { authorization: `Bearer ${env.TRILIUM_COLLABORATION_TOKEN}`, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: res.status, body: await res.json() as T };
    };
}

async function signIn(user: User): Promise<Client> {
    const client = new Client(base);
    const res = await client.submit("/plus/login", "/plus/login", { email: user.email, password: PASSWORD });
    expect(res.status).toBe(303);
    return client;
}

const note = (id: string, title: string): Change => ({ key: `note:${id}`, deleted: false, data: { title }, contentId: null, modified: "2026-01-01 00:00:00.000Z" });

describe("collaboration", () => {
    it("invites by email, and opens the share only to those who accept", async () => {
        const invited = await signIn(ben), other = await signIn(cleo);
        // Each Trilium gets its token when it starts, so all of them run before the test takes tokens.
        for (const client of [ await signIn(ana), invited, other ]) await client.get("/");
        const [ asAna, asBen, asCleo ] = [ await connect(ana), await connect(ben), await connect(cleo) ];
        const created = await asAna<{ share: ShareView; isEmailed: boolean; invitationUrl: string }>("POST", "/shares", { rootNoteId: "projectX1234", title: "Project <X>", members: [ { id: ben.id, role: "write" } ] });
        expect(created.status).toBe(200);
        const { share, isEmailed, invitationUrl } = created.body;
        expect(isEmailed).toBe(true);
        expect(invitationUrl).toBe(`${base}/plus/shared/${share.id}`);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ to: "ben@example.org", subject: 'TriliumPlus: Ana invited you to collaborate on "Project <X>"' });
        expect(sent[0].text).toContain(invitationUrl);

        // An invitation alone gives no access.
        expect((await asBen("GET", `/shares/${share.id}/changes?since=0`)).status).toBe(404);
        expect((await asBen<{ shares: ShareView[] }>("GET", "/state")).body.shares).toEqual([]);

        const visitor = new Client(base);
        expect((await visitor.get(`/plus/shared/${share.id}`)).headers.get("location")).toBe(`/plus/login?next=${encodeURIComponent(`/plus/shared/${share.id}`)}`);
        expect((await other.get(`/plus/shared/${share.id}`)).status).toBe(404);
        await other.submit("/plus/account", `/plus/shared/${share.id}`, { answer: "accept" });
        expect((await asCleo<{ shares: ShareView[] }>("GET", "/state")).body.shares).toEqual([]);

        expect(await (await invited.get("/plus/account")).text()).toContain("Project &lt;X&gt;");
        const page = await (await invited.get(`/plus/shared/${share.id}`)).text();
        expect(page).toContain("Project &lt;X&gt;");
        expect((await invited.request(`/plus/shared/${share.id}`, { method: "POST", form: { answer: "accept" } })).status).toBe(403);
        expect(await (await invited.submit(`/plus/shared/${share.id}`, `/plus/shared/${share.id}`, { answer: "accept" })).text()).toContain("in blue");

        expect((await asBen<{ shares: ShareView[] }>("GET", "/state")).body.shares).toMatchObject([ { role: "write", rootNoteId: "projectX1234", owner: { name: "Ana" } } ]);
        expect((await asAna<{ shares: ShareView[] }>("GET", "/state")).body.shares[0].members).toMatchObject([ { name: "Ben", accepted: true } ]);

        // Changing access invites only the people who are new.
        const changed = await asAna<{ share: ShareView }>("PUT", `/shares/${share.id}`, { members: [ { id: ben.id, role: "read" }, { id: cleo.id, role: "read" } ] });
        expect(changed.body.share.members.map((member) => [ member.name, member.role, member.accepted ])).toEqual([ [ "Ben", "read", true ], [ "Cleo", "read", false ] ]);
        expect(sent.map((message) => message.to)).toEqual([ "ben@example.org", "cleo@example.org" ]);
        await other.submit(`/plus/shared/${share.id}`, `/plus/shared/${share.id}`, { answer: "decline" });
        expect((await asAna<{ shares: ShareView[] }>("GET", "/state")).body.shares[0].members).toHaveLength(1);
        expect((await asBen("PUT", `/shares/${share.id}`, { members: [] })).status).toBe(403);
        expect((await asBen("DELETE", `/shares/${share.id}`)).status).toBe(403);
    });

    it("lets writers push, readers comment, and nobody else in", async () => {
        const store = gateway.collaboration;
        const [ asAna, asBen, asCleo ] = [ await connect(ana), await connect(ben), await connect(cleo) ];
        const { share } = store.createShare(ana.id, "projectX1234", "Project", [ { id: ben.id, role: "read" } ]);
        store.answerInvitation(ben.id, share.id, true);
        const changes = `/shares/${share.id}/changes`;
        const content: Change = { key: "content:projectX1234", deleted: false, data: {}, contentId: "blob1", modified: "2026-01-01 00:00:00.000Z" };

        expect((await asAna("POST", changes, { baseSeq: 0, changes: [ note("projectX1234", "Renamed"), content ] })).status).toBe(422);
        expect((await asAna("POST", `/shares/${share.id}/missing-contents`, { ids: [ "blob1" ] })).body).toEqual({ missing: [ "blob1" ] });
        store.putContent(ana.id, share.id, "blob1", Buffer.from("hello"));
        expect((await asAna("POST", changes, { baseSeq: 0, changes: [ note("projectX1234", "Renamed"), content ] })).body).toEqual({ seq: 1 });
        expect((await asAna("POST", changes, { baseSeq: 0, changes: [ note("projectX1234", "Late") ] })).status).toBe(409);
        expect((await asAna("POST", changes, { baseSeq: 1, changes: [ { ...note("projectX1234", "x"), key: "options:password" } ] })).status).toBe(400);

        expect((await asBen<{ changes: Change[] }>("GET", `${changes}?since=0`)).body.changes.map((change) => change.key).sort()).toEqual([ "content:projectX1234", "note:projectX1234" ]);
        expect(store.getContent(ben.id, share.id, "blob1").toString()).toBe("hello");
        expect(store.listShares(ben.id)[0].title).toBe("Renamed");
        expect((await asBen("POST", changes, { baseSeq: 1, changes: [ note("projectX1234", "Mine") ] })).status).toBe(403);
        expect(() => store.putContent(ben.id, share.id, "blob2", Buffer.from("x"))).toThrow("not change");

        const comments = `/shares/${share.id}/notes/projectX1234/comments`;
        const added = await asBen<{ comments: Comment[] }>("POST", comments, { text: "  Looks good " });
        expect(added.body.comments).toMatchObject([ { text: "Looks good", authorName: "Ben", canDelete: true } ]);
        expect((await asBen("POST", comments, { text: " " })).status).toBe(400);
        expect((await asBen("POST", `/shares/${share.id}/notes/otherNote123/comments`, { text: "x" })).status).toBe(404);
        await asAna("POST", comments, { text: "Thanks" });
        const seen = (await asBen<{ comments: Comment[] }>("GET", comments)).body.comments;
        expect(seen.map((comment) => comment.canDelete)).toEqual([ true, false ]);
        expect((await asBen("DELETE", `/shares/${share.id}/comments/${seen[1].id}`)).status).toBe(404);
        expect((await asAna("DELETE", `/shares/${share.id}/comments/${seen[0].id}`)).status).toBe(200);

        for (const urlPath of [ `${changes}?since=0`, comments, `/shares/${share.id}/contents/blob1` ]) {
            expect((await asCleo("GET", urlPath)).status, urlPath).toBe(404);
        }
        gateway.db.setUserStatus(ben.id, "disabled");
        expect((await asBen("GET", "/state")).status).toBe(401);
        expect((await fetch(`${(await gateway.collaborationServer.instanceEnv(ana.id)).TRILIUM_COLLABORATION_URL}/state`)).status).toBe(401);
    });

    it("wakes the people of a share, and hands it on when its owner is deleted", async () => {
        const store = gateway.collaboration;
        const { share } = store.createShare(ana.id, "projectX1234", "Project", [ { id: ben.id, role: "read" }, { id: cleo.id, role: "write" } ]);
        store.answerInvitation(ben.id, share.id, true);
        store.answerInvitation(cleo.id, share.id, true);

        const before = store.version(ben.id);
        const waiting = store.waitForChange(ben.id, before, 5000);
        store.push(ana.id, share.id, 0, [ note("projectX1234", "Project") ]);
        expect(await waiting).not.toBe(before);
        expect(await store.waitForChange(ben.id, store.version(ben.id), 10)).toBe(store.version(ben.id));

        gateway.db.deleteUser(ana.id);
        store.removeUser(ana.id);
        expect(store.listShares(cleo.id)).toMatchObject([ { role: "owner", title: "Project" } ]);
        store.leaveShare(ben.id, share.id);
        expect(store.listShares(ben.id)).toEqual([]);
        gateway.db.deleteUser(cleo.id);
        store.removeUser(cleo.id);
        expect(() => store.changesSince(cleo.id, share.id, 0)).toThrow("No such share");
    });

    it("keeps people who don't want to be listed out of new invitations", async () => {
        const store = gateway.collaboration;
        const { share } = store.createShare(ana.id, "projectX1234", "Project", [ { id: ben.id, role: "read" } ]);
        const client = await signIn(ben);
        await client.get("/");
        const asAna = await connect(ana);
        const listed = async () => (await asAna<{ people: Person[] }>("GET", "/state")).body.people.map((person) => person.name);
        const isTicked = async () => (await (await client.get("/plus/account")).text()).includes('name="listed" value="1" checked');

        // Everyone is listed until they choose otherwise.
        expect(await listed()).toEqual([ "Ana", "Ben", "Cleo" ]);
        expect(await isTicked()).toBe(true);
        expect((await client.request("/plus/account/listing", { method: "POST", form: {} })).status).toBe(403);
        expect((await client.submit("/plus/account", "/plus/account/listing", {})).headers.get("location")).toBe("/plus/account?ok=unlisted");
        expect(await listed()).toEqual([ "Ana", "Cleo" ]);
        expect(await isTicked()).toBe(false);

        // The share that Ben is in goes on, and Ana can still change what Ben may do there.
        store.answerInvitation(ben.id, share.id, true);
        const changed = await asAna<{ share: ShareView }>("PUT", `/shares/${share.id}`, { members: [ { id: ben.id, role: "write" } ] });
        expect(changed.body.share.members).toMatchObject([ { name: "Ben", role: "write", accepted: true } ]);

        // Another note is out of reach, also for a request that names Ben's account directly.
        const invitation = { rootNoteId: "projectY1234", title: "Other", members: [ { id: ben.id, role: "read" } ] };
        expect((await asAna("POST", "/shares", invitation)).status).toBe(400);
        expect(store.listInvitations(ben.id)).toEqual([]);

        // Ben can share notes of their own meanwhile.
        expect(store.createShare(ben.id, "benNote12345", "Mine", [ { id: ana.id, role: "read" } ]).invited).toHaveLength(1);

        await client.submit("/plus/account", "/plus/account/listing", { listed: "1" });
        expect(await listed()).toEqual([ "Ana", "Ben", "Cleo" ]);
        expect((await asAna("POST", "/shares", invitation)).status).toBe(200);
    });

    it("connects each user's Trilium with a token of its own", async () => {
        const client = await signIn(ana);
        const instance = await (await client.get("/anything", "application/json")).json() as { collaborationUrl: string; collaborationToken: string };
        const res = await fetch(`${instance.collaborationUrl}/state`, { headers: { authorization: `Bearer ${instance.collaborationToken}` } });
        expect(await res.json()).toMatchObject({ userId: ana.id, shares: [] });
    });
});
