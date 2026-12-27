import type { CollaborationRole, NoteType } from "@triliumnext/commons";
import { becca, type BNote, cls, note_service, sql_init, ws } from "@triliumnext/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { type Change, type HubClient, HubError, type HubShare } from "./hub_client.js";
import { CollaborationService, isCollaborationAvailable } from "./index.js";
import { SHARED_COLOR } from "./share_sync.js";
import { isShareableAttribute } from "./snapshot.js";

const LATER = "2999-01-01 00:00:00.000Z";
const EARLIER = "2001-01-01 00:00:00.000Z";

const ME = { id: 1, name: "Me", email: "me@example.com" };
const OTHER = { id: 2, name: "Other", email: "other@example.com" };

/** Stands in for the gateway. The spec plays the other person by calling `change()`. */
class FakeHub {
    version = 1;
    shares: HubShare[] = [];
    entities = new Map<string, Change & { seq: number }>();
    contents = new Map<string, Uint8Array>();
    /** Runs before the next push arrives, as another person who is faster. */
    beforePush: (() => void) | undefined;
    pushes = 0;

    addShare(id: string, rootNoteId: string, role: CollaborationRole) {
        const share: HubShare = {
            id, rootNoteId, role, title: "", seq: 0,
            owner: role === "owner" ? ME : OTHER, members: []
        };
        this.shares.push(share);
        return share;
    }

    change(...changes: (Partial<Change> & { key: string; text?: string })[]) {
        const share = this.shares[0];
        share.seq++;
        for (const { text, ...change } of changes) {
            const contentId = text === undefined ? change.contentId ?? null : `c${this.contents.size}`;
            if (contentId && text !== undefined) {
                this.contents.set(contentId, new TextEncoder().encode(text));
            }
            this.entities.set(change.key, {
                deleted: false, data: {}, modified: LATER, ...change, contentId, seq: share.seq
            });
        }
    }

    addNote(parentNoteId: string | null, noteId: string, text: string, type: NoteType = "text") {
        this.change(
            { key: `note:${noteId}`, data: { title: `Title of ${noteId}`, type, mime: "text/html" } },
            { key: `content:${noteId}`, text },
            ...parentNoteId ? [ {
                key: `branch:${parentNoteId}/${noteId}`, data: { prefix: null, notePosition: 10 }
            } ] : []
        );
    }

    textOf(noteId: string) {
        const contentId = this.entities.get(`content:${noteId}`)?.contentId;
        return contentId && new TextDecoder().decode(this.contents.get(contentId));
    }

    async getState() {
        return { version: this.version, userId: ME.id, people: [ ME, OTHER ], shares: structuredClone(this.shares) };
    }
    async createShare(rootNoteId: string) {
        return { share: this.addShare("s1", rootNoteId, "owner"), isEmailed: true, invitationUrl: "http://x" };
    }
    async deleteShare(id: string) {
        this.shares = this.shares.filter((share) => share.id !== id);
    }
    async leaveShare(id: string) {
        await this.deleteShare(id);
    }
    async getChanges(_id: string, since: number) {
        const changes = [ ...this.entities.values() ].filter(({ seq, deleted }) => seq > since && (since > 0 || !deleted));
        return { seq: this.shares[0].seq, changes: structuredClone(changes) };
    }
    async getMissingContents(_id: string, ids: string[]) {
        return ids.filter((id) => !this.contents.has(id));
    }
    async putContent(_id: string, contentId: string, content: Uint8Array) {
        this.contents.set(contentId, content);
    }
    async getContent(_id: string, contentId: string) {
        return this.contents.get(contentId) as Uint8Array;
    }
    async push(_id: string, baseSeq: number, changes: Change[]) {
        this.beforePush?.();
        this.beforePush = undefined;
        const share = this.shares[0];
        if (baseSeq !== share.seq) {
            throw new HubError(409, "Stale.");
        }
        if (share.role === "read") {
            throw new HubError(403, "No.");
        }
        this.pushes++;
        share.seq++;
        for (const change of changes) {
            this.entities.set(change.key, { ...change, seq: share.seq });
        }
        return { seq: share.seq };
    }
    async getComments() {
        return [];
    }
    waitForChange(_version: number, signal: AbortSignal) {
        return new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("stopped")));
        });
    }
}

describe("collaboration", () => {
    let hub: FakeHub;
    let service: CollaborationService;

    beforeAll(async () => {
        sql_init.initializeDb();
        await sql_init.dbReady;
    });

    beforeEach(async () => {
        hub = new FakeHub();
        service = new CollaborationService(hub as unknown as HubClient);
        service.start();
        await service.sync();
    });

    afterEach(async () => {
        hub.shares = [];
        await service.sync();
        await service.stop();
        vi.restoreAllMocks();
    });

    afterAll(() => vi.unstubAllEnvs());

    function create(parentNoteId: string, title: string, content = `<p>${title}</p>`) {
        return cls.init(() => note_service.createNewNote({
            parentNoteId, title, content, type: "text"
        })).note;
    }

    async function shareFolder() {
        const folder = create("root", "Project");
        const child = create(folder.noteId, "Plan");
        await service.setAccess(folder.noteId, { members: [ { id: OTHER.id, role: "write" } ] });
        await service.sync();
        return { folder, child };
    }

    /** Joins a folder of the other person, with one note in it. */
    async function join(role: CollaborationRole) {
        const suffix = Math.random().toString(36).slice(2, 10);
        const [ folderId, childId ] = [ `folder${suffix}`, `child${suffix}` ];
        hub.addShare(`s${suffix}`, folderId, role);
        hub.addNote(null, folderId, "");
        hub.addNote(folderId, childId, "<p>theirs</p>");
        await service.sync();
        return { folderId, childId };
    }

    const get = (noteId: string) => becca.getNoteOrThrow(noteId);
    const edit = (note: BNote, content: string) => cls.init(() => note.setContent(content));
    const revisionsOf = (noteId: string) => get(noteId).getRevisions()
        .map((revision) => revision.getContent());

    it("is available only behind a gateway", () => {
        vi.stubEnv("TRILIUM_COLLABORATION_URL", "");
        expect(isCollaborationAvailable()).toBe(false);
        vi.stubEnv("TRILIUM_COLLABORATION_URL", "http://127.0.0.1:1");
        vi.stubEnv("TRILIUM_COLLABORATION_TOKEN", "token");
        expect(isCollaborationAvailable()).toBe(true);
    });

    it("sends a shared folder with everything in it, and marks it for the owner", async () => {
        const { folder, child } = await shareFolder();

        expect(hub.entities.get(`note:${folder.noteId}`)?.data).toMatchObject({ title: "Project" });
        expect(hub.textOf(child.noteId)).toBe("<p>Plan</p>");
        expect(hub.entities.has(`branch:${folder.noteId}/${child.noteId}`)).toBe(true);
        expect(hub.entities.has(`branch:root/${folder.noteId}`)).toBe(false);
        expect(get(folder.noteId).getLabelValue("color")).toBe(SHARED_COLOR);
        expect(get(child.noteId).getLabelValue("collaboration")).toBe("owner");
        // The marks are for this person alone.
        expect([ ...hub.entities.keys() ].filter((key) => key.startsWith("attribute:"))).toEqual([]);

        // Nothing changed, so nothing is sent.
        const { pushes } = hub;
        await service.sync();
        expect(hub.pushes).toBe(pushes);

        // Only what changed is sent.
        edit(child, "<p>Plan 2</p>");
        const grandchild = create(child.noteId, "Detail");
        await service.sync();
        const sent = [ ...hub.entities.values() ].filter(({ seq }) => seq === hub.shares[0].seq);
        expect(sent.map(({ key }) => key).sort()).toEqual([
            `branch:${child.noteId}/${grandchild.noteId}`, `content:${child.noteId}`,
            `content:${grandchild.noteId}`, `note:${grandchild.noteId}`
        ]);
    });

    it("keeps private notes, protected notes and personal attributes to their owner", async () => {
        const folder = create("root", "Project");
        const secret = create("root", "Secret");
        const safe = create(folder.noteId, "Safe");
        cls.init(() => {
            get(safe.noteId).setLabel("priority", "high");
            get(safe.noteId).setLabel("shareCredentials", "user:pass");
            get(safe.noteId).setRelation("runOnNoteChange", safe.noteId);
            get(safe.noteId).setRelation("about", secret.noteId);
        });
        const hidden = create(folder.noteId, "Hidden");
        // As in a protected session, which this spec can't open.
        get(hidden.noteId).isProtected = true;
        await service.setAccess(folder.noteId, { members: [ { id: OTHER.id, role: "read" } ] });
        await service.sync();

        const names = [ ...hub.entities.values() ].filter(({ key }) => key.startsWith("attribute:"))
            .map(({ data }) => data?.name);
        expect(names).toEqual([ "priority" ]);
        expect(hub.entities.has(`note:${hidden.noteId}`)).toBe(false);
        expect(hub.entities.has(`note:${secret.noteId}`)).toBe(false);

        // Protecting a note that is shared already doesn't delete it for the others.
        get(safe.noteId).isProtected = true;
        await service.sync();
        expect(hub.entities.get(`note:${safe.noteId}`)?.deleted).toBe(false);
        get(safe.noteId).isProtected = false;
        get(hidden.noteId).isProtected = false;
    });

    it("adds a blue folder to the root when the user joins, and takes it away at the end", async () => {
        const { folderId, childId } = await join("write");

        const folder = get(folderId);
        expect(folder.getParentNotes().map(({ noteId }) => noteId)).toEqual([ "root" ]);
        expect(folder.getOwnedLabelValue("color")).toBe(SHARED_COLOR);
        expect(get(childId).getLabelValue("collaboration")).toBe("write");
        expect(get(childId).getContent()).toBe("<p>theirs</p>");
        expect(hub.pushes).toBe(0);

        // The color is the user's own from here on.
        cls.init(() => folder.setLabel("color", "red"));
        await service.sync();
        expect(hub.pushes).toBe(0);
        expect(folder.getOwnedLabelValue("color")).toBe("red");

        hub.shares = [];
        await service.sync();
        expect(becca.getNote(folderId)).toBeNull();
        expect(becca.getNote(childId)).toBeNull();
    });

    it("waits for the folder when its owner hasn't sent it yet", async () => {
        hub.addShare("early", "earlyfolder", "write");
        await service.sync();
        expect(becca.getNote("earlyfolder")).toBeNull();
        hub.addNote(null, "earlyfolder", "");
        await service.sync();
        expect(get("earlyfolder").title).toBe("Title of earlyfolder");
    });

    it("applies edits, moves and deletions of others", async () => {
        const { folderId, childId } = await join("write");
        hub.addNote(folderId, `${childId}b`, "<p>second</p>");
        await service.sync();
        hub.change(
            { key: `note:${childId}`, data: { title: "Renamed", type: "text", mime: "text/html" } },
            { key: `content:${childId}`, text: "<p>new</p>" },
            { key: `attribute:attr${childId}`, data: { noteId: childId, type: "label", name: "state", value: "open", isInheritable: false, position: 10 } },
            { key: `attachment:att${childId}`, data: { ownerId: childId, role: "file", mime: "text/plain", title: "a.txt", position: 10 }, text: "file" },
            { key: `branch:${folderId}/${childId}`, deleted: true },
            { key: `branch:${childId}b/${childId}`, data: { prefix: null, notePosition: 10 } }
        );
        await service.sync();

        const child = get(childId);
        expect([ child.title, child.getContent(), child.getLabelValue("state") ])
            .toEqual([ "Renamed", "<p>new</p>", "open" ]);
        expect(child.getParentNotes().map(({ noteId }) => noteId)).toEqual([ `${childId}b` ]);
        expect(String(child.getAttachments()[0].getContent())).toBe("file");
        expect(hub.pushes).toBe(0);

        hub.change(
            { key: `attribute:attr${childId}`, deleted: true },
            { key: `attachment:att${childId}`, deleted: true }
        );
        await service.sync();
        expect(get(childId).getLabelValue("state")).toBeNull();
        expect(get(childId).getAttachments()).toEqual([]);

        hub.change(
            { key: `note:${childId}`, deleted: true }, { key: `content:${childId}`, deleted: true },
            { key: `branch:${childId}b/${childId}`, deleted: true }
        );
        await service.sync();
        expect(becca.getNote(childId)).toBeNull();
        expect(hub.pushes).toBe(0);
    });

    it("keeps the later of two edits and saves the other as a revision", async () => {
        const { childId } = await join("write");

        edit(get(childId), "<p>mine</p>");
        hub.change({ key: `content:${childId}`, text: "<p>theirs is later</p>", modified: LATER });
        await service.sync();
        expect(get(childId).getContent()).toBe("<p>theirs is later</p>");
        expect(revisionsOf(childId)).toContain("<p>mine</p>");

        edit(get(childId), "<p>mine is later</p>");
        hub.change({ key: `content:${childId}`, text: "<p>theirs</p>\n", modified: EARLIER });
        await service.sync();
        expect(get(childId).getContent()).toBe("<p>mine is later</p>");
        expect(hub.textOf(childId)).toBe("<p>mine is later</p>");
        expect(revisionsOf(childId)).toHaveLength(2);
    });

    it("takes the changes of somebody who was faster before it sends its own", async () => {
        const { childId } = await join("write");
        cls.init(() => {
            get(childId).title = "My title";
            get(childId).save();
        });
        hub.beforePush = () => hub.change({ key: `content:${childId}`, text: "<p>faster</p>" });
        await service.sync();

        expect(get(childId).getContent()).toBe("<p>faster</p>");
        expect(hub.entities.get(`note:${childId}`)?.data?.title).toBe("My title");
        expect(hub.textOf(childId)).toBe("<p>faster</p>");
    });

    it("keeps a note that others deleted while the user worked on it", async () => {
        const { folderId, childId } = await join("write");
        edit(get(childId), "<p>still needed</p>");
        hub.change(
            { key: `note:${childId}`, deleted: true }, { key: `content:${childId}`, deleted: true },
            { key: `branch:${folderId}/${childId}`, deleted: true }
        );
        await service.sync();

        expect(get(childId).getContent()).toBe("<p>still needed</p>");
        for (const key of [ `note:${childId}`, `content:${childId}`, `branch:${folderId}/${childId}` ]) {
            expect(hub.entities.get(key)?.deleted, key).toBe(false);
        }
    });

    it("gives a person with read access back what they changed or deleted", async () => {
        const { folderId, childId } = await join("read");
        expect(get(childId).getLabelValue("collaboration")).toBe("read");

        edit(get(childId), "<p>scribble</p>");
        const own = create(folderId, "Own");
        await service.sync();
        expect(get(childId).getContent()).toBe("<p>theirs</p>");
        expect(revisionsOf(childId)).toContain("<p>scribble</p>");
        expect(becca.getNote(own.noteId)).not.toBeNull();

        cls.init(() => get(childId).deleteNote());
        await service.sync();
        expect(get(childId).getContent()).toBe("<p>theirs</p>");
        expect(get(childId).getParentNotes()[0].noteId).toBe(folderId);
        expect(hub.pushes).toBe(0);
    });

    it("leaves a share whose folder the user deleted, and ends it for the owner", async () => {
        const { folderId } = await join("write");
        cls.init(() => get(folderId).deleteNote());
        await service.sync();
        expect(hub.shares).toEqual([]);

        const { folder } = await shareFolder();
        cls.init(() => get(folder.noteId).deleteNote());
        await service.sync();
        expect(hub.shares).toEqual([]);
    });

    it("leaves the notes with the owner when the share ends", async () => {
        const { folder, child } = await shareFolder();
        await service.stopSharing(child.noteId);
        expect(get(child.noteId).getLabelValue("collaboration")).toBeNull();
        expect(get(folder.noteId).getLabelValue("color")).toBeNull();
    });

    it("lets a change of others reach no private note and run no code", async () => {
        const mine = create("root", "Private", "<p>private</p>");
        const { folderId, childId } = await join("write");
        hub.change(
            { key: `note:${mine.noteId}`, data: { title: "Taken", type: "text", mime: "text/html" } },
            { key: `content:${mine.noteId}`, text: "taken" },
            { key: `branch:${folderId}/${mine.noteId}`, data: { prefix: null, notePosition: 1 } },
            { key: `branch:root/${childId}`, data: { prefix: null, notePosition: 1 } },
            { key: `attribute:evil1${childId}`, data: { noteId: mine.noteId, type: "label", name: "x", value: "", isInheritable: false, position: 0 } },
            { key: `attribute:evil2${childId}`, data: { noteId: childId, type: "label", name: "run", value: "backendStartup", isInheritable: false, position: 0 } },
            { key: `content:${childId}`, text: "<p>hi<img src=\"x\" onerror=\"alert(1)\"></p><script>alert(1)</script>" },
            { key: "note:_hidden", data: { title: "Taken", type: "text", mime: "text/html" } }
        );
        await service.sync();

        expect([ mine.title, mine.getContent() ]).toEqual([ "Private", "<p>private</p>" ]);
        expect(mine.getParentNotes().map(({ noteId }) => noteId)).toEqual([ "root" ]);
        expect(get(childId).getParentNotes().map(({ noteId }) => noteId)).toEqual([ folderId ]);
        expect(mine.hasLabel("x")).toBe(false);
        expect(get(childId).hasLabel("run")).toBe(false);
        expect(get(childId).getContent()).not.toMatch(/script|onerror/);
        expect(get("_hidden").title).not.toBe("Taken");
    });

    it("refuses a shared folder that names a private note as its root", async () => {
        const mine = create("root", "Private");
        hub.addShare("evil", mine.noteId, "write");
        hub.addNote(null, mine.noteId, "taken");
        await service.sync();
        expect(mine.title).toBe("Private");
        expect(mine.hasLabel("collaboration")).toBe(false);
        expect(hub.pushes).toBe(0);
    });

    it("tells who takes part, and which notes can't be shared", async () => {
        const { folder, child } = await shareFolder();
        const outer = create("root", "Outer");
        expect(await service.getNote(child.noteId)).toMatchObject({
            share: { rootNoteId: folder.noteId, role: "owner" }, userId: ME.id, people: [ ME, OTHER ], obstacle: null
        });
        expect(await service.getNote(outer.noteId)).toMatchObject({ share: null, obstacle: null });
        expect((await service.getNote("root")).obstacle).toBe("system");
        expect((await service.getNote("_hidden")).obstacle).toBe("system");
        cls.init(() => folder.cloneTo(outer.noteId));
        expect((await service.getNote(outer.noteId)).obstacle).toBe("contains-share");
        await expect(service.setAccess(outer.noteId, { members: [] })).rejects.toThrow();
        await expect(service.getComments(outer.noteId)).rejects.toThrow();
        expect(await service.getComments(child.noteId)).toEqual([]);
    });

    it("syncs by itself after an edit, and tells the clients of news", async () => {
        const { child } = await shareFolder();
        edit(child, "<p>by itself</p>");
        await vi.waitFor(() => expect(hub.textOf(child.noteId)).toBe("<p>by itself</p>"), 5000);

        const send = vi.spyOn(ws, "sendMessageToAllClients");
        const other = new CollaborationService(hub as unknown as HubClient);
        other.start();
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: "collaboration-changed" }));
        await other.stop();
    });

    it("sorts attributes into shared and personal ones", () => {
        const shareable = [ [ "label", "priority" ], [ "label", "due" ], [ "relation", "template" ], [ "label", "webViewSrc", "https://example.com" ] ];
        const personal = [
            [ "label", "run" ], [ "label", "child:run" ], [ "relation", "renderNote" ], [ "label", "reminder:snooze" ],
            [ "label", "shareAlias" ], [ "label", "inbox" ], [ "label", "action" ], [ "label", "webViewSrc", "javascript:alert(1)" ]
        ];
        for (const [ type, name, value = "" ] of shareable) expect(isShareableAttribute(type, name, value), name).toBe(true);
        for (const [ type, name, value = "" ] of personal) expect(isShareableAttribute(type, name, value), name).toBe(false);
    });
});
