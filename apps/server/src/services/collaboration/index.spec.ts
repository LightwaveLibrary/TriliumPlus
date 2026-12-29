import type { CollaborationRole, NoteType } from "@triliumnext/commons";
import { becca, BNote, cls, getLog, note_service, notifications, options, sql_init, ws } from "@triliumnext/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { type Change, type HubClient, HubError, type HubShare, type NoteChange } from "./hub_client.js";
import {
    CollaborationService, getCollaboration, isCollaborationAvailable, startCollaboration
} from "./index.js";
import { SHARED_COLOR } from "./share_sync.js";
import { isShareableAttribute } from "./snapshot.js";
import { isWrittenByOthers } from "./state.js";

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
    /** What the gateway has to tell of, which it gives once. */
    toTell: NoteChange[] = [];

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
    async takeChangesToTell() {
        return this.toTell.splice(0);
    }
    updateAccess = vi.fn(async () => ({ share: this.shares[0] }));
    addComment = vi.fn(async () => []);
    deleteComment = vi.fn(async () => undefined);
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
        ].sort());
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
        expect(hub.shares).toEqual([]);
        expect(get(child.noteId).getLabelValue("collaboration")).toBeNull();
        expect(get(folder.noteId).getLabelValue("color")).toBeNull();
    });

    it("keeps a color that the owner chose", async () => {
        const [ before, after ] = [ create("root", "Red"), create("root", "Green") ];
        cls.init(() => before.setLabel("color", "red"));
        await service.setAccess(before.noteId, { members: [] });
        await service.sync();
        await service.stopSharing(before.noteId);
        expect(before.getOwnedLabelValue("color")).toBe("red");

        await service.setAccess(after.noteId, { members: [] });
        await service.sync();
        cls.init(() => after.setLabel("color", "green"));
        await service.stopSharing(after.noteId);
        expect(after.getOwnedLabelValue("color")).toBe("green");
    });

    it("lets a person leave", async () => {
        const { folderId, childId } = await join("write");
        await service.stopSharing(childId);
        expect(hub.shares).toEqual([]);
        expect(becca.getNote(folderId)).toBeNull();
    });

    it("deletes for the others what the owner deletes", async () => {
        const { folder, child } = await shareFolder();
        cls.init(() => child.deleteNote());
        await service.sync();
        for (const key of [ `note:${child.noteId}`, `content:${child.noteId}`, `branch:${folder.noteId}/${child.noteId}` ]) {
            expect(hub.entities.get(key), key).toMatchObject({ deleted: true, data: null });
        }
        const { pushes } = hub;
        await service.sync();
        expect(hub.pushes).toBe(pushes);
    });

    it("sends a note that is in two places once, and files as they are", async () => {
        const folder = create("root", "Project");
        const [ a, b ] = [ create(folder.noteId, "A"), create(folder.noteId, "B") ];
        const twice = create(a.noteId, "Twice");
        const bytes = new Uint8Array([ 0, 255, 128 ]);
        const attachment = cls.init(() => {
            twice.cloneTo(b.noteId);
            twice.saveAttachment({ role: "tocCache", mime: "image/webp", title: "derived", content: "x" });
            return twice.saveAttachment({ role: "file", mime: "application/octet-stream", title: "a.bin", content: bytes });
        });
        // The gateway can ask for a content that was replaced since.
        vi.spyOn(hub, "getMissingContents").mockImplementation(async (_id, ids) => [ ...ids, "replaced" ]);
        await service.setAccess(folder.noteId, { members: [] });
        await service.sync();

        for (const parent of [ a, b ]) {
            expect(hub.entities.has(`branch:${parent.noteId}/${twice.noteId}`)).toBe(true);
        }
        const attachments = [ ...hub.entities.values() ].filter(({ key }) => key.startsWith("attachment:"));
        expect(attachments.map(({ key }) => key)).toEqual([ `attachment:${attachment.attachmentId}` ]);
        expect([ ...hub.contents.get(attachments[0].contentId ?? "") ?? [] ]).toEqual([ ...bytes ]);
        expect(hub.contents.has("replaced")).toBe(false);
    });

    it("sends nothing of a folder that got protected, or of a note without content", async () => {
        const { folder, child } = await shareFolder();
        const { pushes } = hub;
        get(folder.noteId).isProtected = true;
        edit(child, "<p>waits</p>");
        await service.sync();
        expect(hub.pushes).toBe(pushes);
        get(folder.noteId).isProtected = false;

        const empty = create(folder.noteId, "Empty");
        empty.blobId = undefined;
        await service.sync();
        expect(hub.entities.has(`note:${empty.noteId}`)).toBe(true);
        expect(hub.entities.has(`content:${empty.noteId}`)).toBe(false);
    });

    it("tries again later when the gateway refuses a change", async () => {
        const logged = vi.spyOn(getLog(), "error").mockImplementation(() => undefined);
        const { child } = await shareFolder();
        edit(child, "<p>later</p>");
        hub.beforePush = () => {
            hub.beforePush = undefined;
            throw new HubError(500, "Broken.");
        };
        await service.sync();
        expect(logged.mock.calls.join()).toContain("Broken.");
        expect(hub.textOf(child.noteId)).toBe("<p>Plan</p>");
        await service.sync();
        expect(hub.textOf(child.noteId)).toBe("<p>later</p>");
    });

    it("updates what is there already in place", async () => {
        const { folderId, childId } = await join("write");
        const attribute = (id: string, data: object) => ({
            key: `attribute:${id}${childId}`,
            data: { noteId: childId, type: "label", name: "state", value: "open", isInheritable: false, position: 10, ...data }
        });
        const file = { ownerId: childId, role: "file", mime: "text/plain", title: "a.txt" };
        const relation = { type: "relation", name: "about", value: folderId };
        hub.change(
            attribute("attr1", {}), attribute("attr2", { name: "old" }), attribute("attr3", relation),
            { key: `attachment:att${childId}`, data: file, text: "one" }
        );
        await service.sync();
        const label = becca.attributes[`attr1${childId}`];
        hub.change(
            { key: `branch:${folderId}/${childId}`, data: { prefix: "New", notePosition: 70 } },
            attribute("attr1", { value: "<b onclick=\"alert(1)\">done</b>", position: undefined }),
            attribute("attr2", { name: "new" }), attribute("attr3", { ...relation, position: 20 }),
            { key: `attachment:att${childId}`, data: { ...file, title: "b.txt", position: 20 }, text: "two" }
        );
        await service.sync();

        const child = get(childId);
        expect(child.getParentBranches()[0]).toMatchObject({ prefix: "New", notePosition: 70 });
        expect(becca.attributes[`attr1${childId}`]).toBe(label);
        expect(label).toMatchObject({ value: "<b>done</b>", position: 0 });
        expect([ child.hasLabel("old"), child.hasLabel("new") ]).toEqual([ false, true ]);
        expect(child.getRelation("about")).toMatchObject({ value: folderId, position: 20 });
        const [ attachment ] = child.getAttachments();
        expect([ attachment.title, String(attachment.getContent()) ]).toEqual([ "b.txt", "two" ]);

        // Only the title changed, so the content stays.
        hub.change({ key: `attachment:att${childId}`, data: { ...file, title: "c.txt" } });
        hub.change(attribute("attr3", { ...relation, value: childId }));
        await service.sync();
        const [ renamed ] = get(childId).getAttachments();
        expect([ renamed.title, String(renamed.getContent()) ]).toEqual([ "c.txt", "two" ]);
        expect(child.getRelationValue("about")).toBe(childId);
    });

    it("takes notes of every kind with their dates, also in the place of a stand-in", async () => {
        const { folderId, childId } = await join("write");
        const [ code, book, standIn ] = [ "code", "book", "stand" ].map((kind) => `${kind}${childId}`);
        cls.init(() => new BNote({ noteId: standIn } as ConstructorParameters<typeof BNote>[0]));
        hub.addNote(folderId, code, "a < b && <script>", "code");
        hub.addNote(folderId, book, "<p onclick=\"alert(1)\">list</p>", "book");
        hub.addNote(folderId, standIn, "<p>real</p>");
        const dates = { dateCreated: "2020-01-02 03:04:05.678+0100", utcDateCreated: "2020-01-02 02:04:05.678Z" };
        const data = { title: "Dated", type: "text", mime: "text/html" };
        hub.change(
            { key: `note:dated${childId}`, data: { ...data, ...dates } },
            { key: `note:wrong${childId}`, data: { ...data, ...dates, utcDateCreated: "yesterday" } },
            ...[ "dated", "wrong" ].map((kind) => ({ key: `branch:${folderId}/${kind}${childId}`, data: {} }))
        );
        await service.sync();

        expect(get(code).getContent()).toBe("a < b && <script>");
        expect(get(book).getContent()).toBe("<p>list</p>");
        expect(get(standIn).getContent()).toBe("<p>real</p>");
        expect(get(`dated${childId}`)).toMatchObject(dates);
        expect(get(`wrong${childId}`).dateCreated).not.toBe(dates.dateCreated);
    });

    it("settles a conflict about a title or a deleted note without a revision", async () => {
        const { childId } = await join("write");
        cls.init(() => {
            get(childId).title = "Mine";
            get(childId).save();
        });
        hub.change({ key: `note:${childId}`, data: { title: "Theirs", type: "text", mime: "text/html" }, modified: EARLIER });
        await service.sync();
        expect(hub.entities.get(`note:${childId}`)?.data?.title).toBe("Mine");
        expect(revisionsOf(childId)).toEqual([]);

        cls.init(() => get(childId).deleteNote());
        hub.change({ key: `content:${childId}`, text: "<p>theirs</p>" });
        await service.sync();
        expect(becca.getNote(childId)).toBeNull();
        expect(hub.entities.get(`content:${childId}`)?.deleted).toBe(true);
    });

    it("keeps a deleted note that changed in several ways, with the folder around it", async () => {
        const { folderId, childId } = await join("write");
        const grandchildId = `grand${childId}`;
        hub.addNote(childId, grandchildId, "<p>below</p>");
        await service.sync();
        edit(get(grandchildId), "<p>needed</p>");
        cls.init(() => {
            get(grandchildId).title = "Needed";
            get(grandchildId).save();
        });
        hub.change(...[ childId, grandchildId ].flatMap((id) => [
            { key: `note:${id}`, deleted: true }, { key: `content:${id}`, deleted: true }
        ]), { key: `branch:${folderId}/${childId}`, deleted: true }, { key: `branch:${childId}/${grandchildId}`, deleted: true });
        await service.sync();
        expect(get(grandchildId)).toMatchObject({ title: "Needed" });
        expect(get(grandchildId).getParentNotes()[0].noteId).toBe(childId);
        expect(hub.entities.get(`note:${childId}`)?.deleted).toBe(false);
    });

    it("gives a reader the changes of others together with what they get back", async () => {
        const { folderId, childId } = await join("read");
        hub.addNote(folderId, `${childId}b`, "<p>second</p>");
        await service.sync();
        edit(get(childId), "<p>scribble</p>");
        edit(get(`${childId}b`), "<p>scribble</p>");
        hub.change({ key: `content:${childId}`, text: "<p>news</p>" });
        await service.sync();
        expect(get(childId).getContent()).toBe("<p>news</p>");
        expect(get(`${childId}b`).getContent()).toBe("<p>second</p>");

        // A note that the reader protected can't be written to.
        const logged = vi.spyOn(getLog(), "error").mockImplementation(() => undefined);
        get(childId).isProtected = true;
        hub.change({ key: `content:${childId}`, text: "<p>more</p>" });
        await service.sync();
        expect(logged.mock.calls.join()).toContain("The note is protected.");
        get(childId).isProtected = false;
    });

    it("leaves out changes that are not valid", async () => {
        const logged = vi.spyOn(getLog(), "error").mockImplementation(() => undefined);
        const mine = create("root", "Private");
        const { label, attachment } = cls.init(() => {
            mine.setLabel("own", "1");
            const attachment = mine.saveAttachment({ role: "file", mime: "text/plain", title: "own", content: "own" });
            return { label: mine.getOwnedLabels("own")[0], attachment };
        });
        const { folderId, childId } = await join("write");
        const grandchildId = `grand${childId}`;
        hub.addNote(childId, grandchildId, "");
        await service.sync();
        const base = { noteId: childId, type: "label", name: "x", value: "", isInheritable: false, position: 0 };
        const file = { ownerId: childId, role: "file", mime: "text/plain", title: "a.txt", position: 0 };
        hub.change(
            { key: `branch:${grandchildId}/${childId}`, data: { prefix: null, notePosition: 1 } },
            { key: `branch:root/${mine.noteId}`, deleted: true },
            { key: `attribute:${label.attributeId}`, data: base },
            { key: `attribute:lost${childId}`, data: { ...base, type: "relation", value: "nosuchnote" } },
            { key: `attachment:bad${childId}`, data: { ...file, title: 5 }, text: "x" },
            { key: `attachment:none${childId}`, data: file },
            { key: `attachment:${attachment.attachmentId}`, data: file, text: "taken" }
        );
        await service.sync();
        const errors = logged.mock.calls.join("\n");
        for (const id of [ `${grandchildId}/${childId}`, label.attributeId, `lost${childId}`, `bad${childId}`, attachment.attachmentId ]) {
            expect(errors).toContain(`${id}'`);
        }
        hub.change(
            { key: `attribute:${label.attributeId}`, deleted: true, data: null },
            { key: `attachment:${attachment.attachmentId}`, deleted: true }
        );
        await service.sync();

        expect(get(childId).getParentNotes().map(({ noteId }) => noteId)).toEqual([ folderId ]);
        expect(get(childId).getOwnedAttributes()).toEqual([]);
        expect(get(childId).getAttachments()).toEqual([]);
        expect(mine.getParentNotes()).toHaveLength(1);
        expect(mine.getOwnedLabelValue("own")).toBe("1");
        expect(String(mine.getAttachments()[0].getContent())).toBe("own");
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

    it("remembers whose code a note holds, also after the share ended", async () => {
        const { folder, child } = await shareFolder();
        expect([ folder, child ].some(({ noteId }) => isWrittenByOthers(noteId))).toBe(false);

        hub.change({ key: `content:${child.noteId}`, text: "<p>theirs</p>" });
        await service.sync();
        expect(isWrittenByOthers(child.noteId)).toBe(true);
        expect(isWrittenByOthers(folder.noteId)).toBe(false);

        hub.shares = [];
        await service.sync();
        expect(isWrittenByOthers(child.noteId)).toBe(true);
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
        // OTHER no longer wants to be listed, which concerns only the notes they aren't in yet.
        const state = await hub.getState();
        const getState = vi.spyOn(hub, "getState").mockResolvedValue({
            ...state,
            people: [ ME ],
            shares: state.shares.map((share) => ({ ...share, members: [ { ...OTHER, role: "read" as const, accepted: true } ] }))
        });
        expect((await service.getNote(child.noteId)).people).toEqual([ ME, OTHER ]);
        expect((await service.getNote(outer.noteId)).people).toEqual([ ME ]);
        getState.mockRestore();
        expect(await service.getNote(outer.noteId)).toMatchObject({ share: null, obstacle: null });
        expect((await service.getNote("root")).obstacle).toBe("system");
        expect((await service.getNote("_hidden")).obstacle).toBe("system");
        cls.init(() => folder.cloneTo(outer.noteId));
        expect((await service.getNote(outer.noteId)).obstacle).toBe("contains-share");
        await expect(service.setAccess(outer.noteId, { members: [] })).rejects.toThrow();
        await expect(service.getComments(outer.noteId)).rejects.toThrow();
        expect(await service.getComments(child.noteId)).toEqual([]);
        const hidden = create("root", "Hidden");
        hidden.isProtected = true;
        expect((await service.getNote(hidden.noteId)).obstacle).toBe("protected");
        hidden.isProtected = false;
    });

    it("changes the people of a share, and hands comments to the gateway", async () => {
        const { child } = await shareFolder();
        await service.setAccess(child.noteId, { members: [] });
        expect(hub.updateAccess).toHaveBeenCalledWith("s1", { members: [] });
        await service.addComment(child.noteId, "Hello");
        expect(hub.addComment).toHaveBeenCalledWith("s1", child.noteId, "Hello");
        await service.deleteComment(child.noteId, "c1");
        expect(hub.deleteComment).toHaveBeenCalledWith("s1", "c1");
        // Right after the start, before the first sync.
        const fresh = new CollaborationService(hub as unknown as HubClient);
        expect(await fresh.getComments(child.noteId)).toEqual([]);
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
        send.mockClear();
        await other.sync();
        expect(send).not.toHaveBeenCalled();
    });

    it("shows one notification about what others changed, unless that is off", async () => {
        const { folderId, childId } = await join("write");
        const list = () => cls.init(() => notifications.getNotificationService().list())
            .filter(({ producer }) => producer === "trilium:collaboration");
        /** Starts a service, which asks for the changes at once, and returns its notification. */
        const tell = async (...changes: Partial<NoteChange>[]) => {
            for (const { id } of list()) {
                cls.init(() => notifications.getNotificationService().dismissById(id));
            }
            hub.toTell = changes.map((change) => ({
                noteId: childId, title: "Plan", kind: "changed", authors: [ "Other" ],
                rootNoteId: folderId, rootTitle: "R&D / Project", ...change
            }));
            const other = new CollaborationService(hub as unknown as HubClient);
            other.start();
            await vi.waitFor(() => expect(hub.toTell).toEqual([]));
            await other.stop();
            expect(list().length).toBeLessThanOrEqual(1);
            return list().at(0);
        };

        expect(await tell({ title: "Plan\t\n<b>" })).toMatchObject({
            title: "Plan <b>", description: "Changed by Other in R&D / Project", noteId: childId
        });
        expect(await tell({ noteId: folderId, title: "Project", authors: [] })).toMatchObject({
            title: "Project", description: "Changed", noteId: folderId
        });
        // A deleted note can't be opened, so its folder is.
        expect(await tell({ noteId: "gone1234", kind: "deleted" })).toMatchObject({
            description: "Deleted by Other in R&D / Project", noteId: folderId
        });
        const unknown = await tell({ noteId: "notHere1", kind: "added" });
        expect(unknown).toMatchObject({ title: "Plan" });
        expect(unknown?.sensitive).toBeFalsy();

        const many = await tell(...Array.from({ length: 12 }, (_, i) => ({ title: `Note ${i}` })));
        expect(many).toMatchObject({ title: "12 shared notes changed", noteId: folderId });
        expect(many?.description?.split("\n")).toHaveLength(11);
        expect(many?.description).toMatch(/^Note 0: Changed by Other\n[^]*And 2 more$/);
        expect((await tell({}, { rootNoteId: "another1" }))?.noteId).toBeUndefined();

        cls.init(() => options.setOption("collaborationNotificationsEnabled", "false"));
        try {
            expect(await tell({})).toBeUndefined();
        } finally {
            cls.init(() => options.setOption("collaborationNotificationsEnabled", "true"));
        }

        const logged = vi.spyOn(getLog(), "error").mockImplementation(() => undefined);
        vi.spyOn(hub, "takeChangesToTell").mockRejectedValue(new Error("no answer"));
        const failing = new CollaborationService(hub as unknown as HubClient);
        failing.start();
        await vi.waitFor(() => expect(logged.mock.calls.join()).toContain("no answer"));
        await failing.stop();
    });

    it("starts once behind a gateway, and asks again after it did not answer", async () => {
        const logged = vi.spyOn(getLog(), "error").mockImplementation(() => undefined);
        const gateway = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no gateway"));
        vi.stubEnv("TRILIUM_COLLABORATION_URL", "");
        startCollaboration();
        expect(() => getCollaboration()).toThrow(HubError);

        vi.useFakeTimers({ toFake: [ "setTimeout", "clearTimeout" ] });
        try {
            vi.stubEnv("TRILIUM_COLLABORATION_URL", "http://127.0.0.1:1");
            vi.stubEnv("TRILIUM_COLLABORATION_TOKEN", "token");
            startCollaboration();
            const started = getCollaboration();
            startCollaboration();
            expect(getCollaboration()).toBe(started);
            await vi.advanceTimersByTimeAsync(0);
            expect(logged.mock.calls.join()).toContain("no gateway");
            const { length } = gateway.mock.calls;
            await vi.advanceTimersByTimeAsync(5_000);
            expect(gateway.mock.calls.length).toBeGreaterThan(length);
            await started.stop();
            await vi.advanceTimersByTimeAsync(5_000);
        } finally {
            vi.useRealTimers();
        }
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
