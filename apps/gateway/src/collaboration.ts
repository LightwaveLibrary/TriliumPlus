import Database, { type Database as DatabaseType } from "better-sqlite3";
import { randomBytes } from "node:crypto";
import path from "node:path";

import { upgradeSchema } from "./schema.ts";

/** What an invited person may do with a shared note: only read it, or write to it too. */
export type AccessRole = "read" | "write";

/** A person whom the owner invited. They see nothing of the note until they accept. */
export interface Member extends Person {
    role: AccessRole;
    accepted: boolean;
}

export interface Invitation {
    shareId: string;
    title: string;
    role: AccessRole;
    owner: Person;
    accepted: boolean;
}

/** A person who is active in the organization, as other people see them. */
export interface Person {
    id: number;
    name: string;
    email: string;
}

/** Looks up the people of the organization, who live in `gateway.db`. */
export interface PeopleDirectory {
    /** Everyone who can sign in now. */
    listActive(): Person[];
    /** Those of them who can be invited to a note: everyone who didn't choose to stay out of the list. */
    listInvitable(): Person[];
}

/** One entity of a shared subtree: a note, its content, a branch, an attribute or an attachment. */
export interface Change {
    key: string;
    deleted: boolean;
    data: Record<string, unknown> | null;
    contentId: string | null;
    /** The UTC date of the change, which settles a conflict. */
    modified: string;
}

export interface ShareView {
    id: string;
    rootNoteId: string;
    title: string;
    seq: number;
    role: "owner" | AccessRole;
    owner: Person;
    members: Member[];
}

export interface Comment {
    id: string;
    noteId: string;
    authorId: number;
    authorName: string;
    text: string;
    createdAt: number;
    canDelete: boolean;
}

/** How a person hears of what others changed. Each way keeps track by itself of what it told. */
export type NoticeChannel = "email" | "bell";

/** A shared note that others changed since the last notice to a person. */
export interface NoteChange {
    noteId: string;
    title: string;
    kind: "added" | "changed" | "deleted";
    /** The names of the people who did it, without the accounts that are gone. */
    authors: string[];
    /** The note or folder that was shared, which can be the note itself. */
    rootNoteId: string;
    rootTitle: string;
}

/** What a notice has to tell, and the step of each share that it reaches. */
export interface PendingChanges {
    changes: NoteChange[];
    reached: Map<string, number>;
}

/** Whom the owner wants in the share, and what each of them may do. */
export type Access = { id: number; role: AccessRole }[];

/** A request that the store refuses, with the HTTP status that answers it. */
export class CollaborationError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

interface ShareRow {
    id: string;
    root_note_id: string;
    owner_id: number;
    title: string;
    seq: number;
}

interface EditRow {
    note_id: string;
    author_id: number;
    added_seq: number;
    deleted: number;
    title: string;
    note_title: string | null;
}

interface CommentRow {
    id: string;
    note_id: string;
    author_id: number;
    author_name: string;
    text: string;
    created_at: number;
}

/** A new column or table goes only here: `upgradeSchema()` adds it to existing databases. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY,
    root_note_id TEXT NOT NULL UNIQUE,
    owner_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
    share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('read', 'write')),
    invited_at INTEGER NOT NULL,
    accepted_at INTEGER,
    PRIMARY KEY (share_id, user_id)
);
CREATE TABLE IF NOT EXISTS entities (
    share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    seq INTEGER NOT NULL,
    deleted INTEGER NOT NULL,
    data TEXT,
    content_id TEXT,
    modified TEXT NOT NULL,
    PRIMARY KEY (share_id, key)
);
CREATE INDEX IF NOT EXISTS entities_seq ON entities(share_id, seq);
CREATE INDEX IF NOT EXISTS entities_content ON entities(share_id, content_id);
CREATE TABLE IF NOT EXISTS contents (
    share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    content_id TEXT NOT NULL,
    content BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (share_id, content_id)
);
CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    note_id TEXT NOT NULL,
    author_id INTEGER NOT NULL,
    author_name TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_note ON comments(share_id, note_id, created_at);
CREATE TABLE IF NOT EXISTS note_edits (
    share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    note_id TEXT NOT NULL,
    author_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    added_seq INTEGER NOT NULL,
    deleted INTEGER NOT NULL,
    title TEXT NOT NULL,
    PRIMARY KEY (share_id, note_id, author_id)
);
CREATE INDEX IF NOT EXISTS note_edits_seq ON note_edits(share_id, seq);
CREATE TABLE IF NOT EXISTS noticed_shares (
    share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (share_id, user_id, channel)
);
CREATE TABLE IF NOT EXISTS notices (
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, channel)
);
`;

const NOTE_ID = /^[A-Za-z0-9][A-Za-z0-9_]{3,63}$/;
const CHANGE_KEY = /^(note|content|branch|attribute|attachment):[A-Za-z0-9_/]{4,140}$/;
const CONTENT_ID = /^[A-Za-z0-9_+/=-]{1,100}$/;
export const MAX_COMMENT_LENGTH = 10_000;
/** How long an uploaded content that no entity names yet is kept for the push that names it. */
const UPLOAD_GRACE_MS = 60 * 60 * 1000;

/**
 * Holds every shared note and folder of the organization in `collaboration.db`. Each person's Trilium
 * pushes its changes here and pulls those of the others, so people don't have to be online together.
 * This is where access is enforced: a person reaches only the shares they were given.
 */
export class CollaborationStore {
    private readonly db: DatabaseType;
    private readonly people: PeopleDirectory;
    private readonly waiting = new Set<{ userId: number; wake: () => void }>();
    /** Changes with every write a person should hear of, and with every start of the gateway. */
    private readonly versions = new Map<number, number>();
    private readonly firstVersion = Date.now();

    constructor(dataDir: string, people: PeopleDirectory) {
        this.people = people;
        this.db = new Database(path.join(dataDir, "collaboration.db"));
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("foreign_keys = ON");
        upgradeSchema(this.db, SCHEMA, dataDir, "collaboration");
    }

    close() {
        this.wake(() => true);
        this.db.close();
    }

    /** The shares that a person owns or has accepted. */
    listShares(userId: number): ShareView[] {
        const rows = this.db.prepare("SELECT * FROM shares ORDER BY created_at, id").all() as ShareRow[];
        const people = this.activePeople();
        return rows.flatMap((row) => {
            const role = this.roleOf(row, userId);
            return role ? [ this.view(row, role, people) ] : [];
        });
    }

    createShare(userId: number, rootNoteId: string, title: string, access: Access): { share: ShareView; invited: Member[] } {
        if (!NOTE_ID.test(rootNoteId) || rootNoteId === "root") throw new CollaborationError(400, "This note can't be shared.");
        this.checkAccess(userId, access);
        if (!access.length) throw new CollaborationError(400, "Invite at least one person.");
        const id = randomBytes(12).toString("hex");
        this.db.transaction(() => {
            if (this.db.prepare("SELECT 1 FROM shares WHERE root_note_id = ?").get(rootNoteId)) {
                throw new CollaborationError(409, "This note is shared already.");
            }
            this.db.prepare("INSERT INTO shares (id, root_note_id, owner_id, title, created_at) VALUES (?, ?, ?, ?, ?)")
                .run(id, rootNoteId, userId, title.slice(0, 300), Date.now());
            this.writeMembers(id, access);
        })();
        this.notifyShare(id);
        const share = this.requireView(userId, id);
        return { share, invited: share.members };
    }

    /**
     * Replaces the people of a share and what each may do, which only its owner can. Someone who accepted
     * already isn't asked again. Returns the people who are new, and so are to be invited.
     */
    updateAccess(userId: number, shareId: string, access: Access): { share: ShareView; invited: Member[] } {
        const row = this.requireOwned(userId, shareId);
        const known = new Set((this.db.prepare("SELECT user_id FROM members WHERE share_id = ?").all(shareId) as { user_id: number }[]).map((member) => member.user_id));
        this.checkAccess(userId, access, known);
        const audience = this.audience(row);
        this.db.transaction(() => {
            const kept = new Set(access.map(({ id }) => id));
            const active = this.activePeople();
            for (const id of known) {
                // The owner doesn't see a disabled account, so its place is kept for when it is enabled.
                if (!kept.has(id) && active.has(id)) this.db.prepare("DELETE FROM members WHERE share_id = ? AND user_id = ?").run(shareId, id);
            }
            this.writeMembers(shareId, access);
        })();
        this.notifyUsers(audience);
        const share = this.requireView(userId, shareId);
        return { share, invited: share.members.filter((member) => !known.has(member.id)) };
    }

    /** Stops a share for everyone. Only its owner can. */
    deleteShare(userId: number, shareId: string) {
        const audience = this.audience(this.requireOwned(userId, shareId));
        this.db.prepare("DELETE FROM shares WHERE id = ?").run(shareId);
        this.notifyUsers(audience);
    }

    leaveShare(userId: number, shareId: string) {
        const { row, role } = this.requireShare(userId, shareId);
        if (role === "owner") throw new CollaborationError(400, "The owner can't leave their own share.");
        const audience = this.audience(row);
        this.db.prepare("DELETE FROM members WHERE share_id = ? AND user_id = ?").run(shareId, userId);
        this.notifyUsers(audience);
    }

    /** What a person was invited to and hasn't answered yet. */
    listInvitations(userId: number): Invitation[] {
        const ids = this.db.prepare("SELECT share_id FROM members WHERE user_id = ? AND accepted_at IS NULL ORDER BY invited_at").all(userId) as { share_id: string }[];
        return ids.flatMap(({ share_id }) => this.getInvitation(userId, share_id) ?? []);
    }

    getInvitation(userId: number, shareId: string): Invitation | undefined {
        const row = this.db.prepare(`SELECT shares.*, members.role, members.accepted_at FROM shares JOIN members ON members.share_id = shares.id
            WHERE shares.id = ? AND members.user_id = ?`).get(shareId, userId) as (ShareRow & { role: AccessRole; accepted_at: number | null }) | undefined;
        if (!row) return undefined;
        return { shareId: row.id, title: row.title, role: row.role, owner: this.ownerOf(row, this.activePeople()), accepted: row.accepted_at !== null };
    }

    /** Accepts or declines an invitation. Returns `false` when there is none to answer. */
    answerInvitation(userId: number, shareId: string, accept: boolean): boolean {
        const row = this.db.prepare("SELECT * FROM shares WHERE id = ?").get(shareId) as ShareRow | undefined;
        if (!row) return false;
        const audience = this.audience(row);
        const { changes } = accept
            ? this.db.prepare("UPDATE members SET accepted_at = ? WHERE share_id = ? AND user_id = ? AND accepted_at IS NULL").run(Date.now(), shareId, userId)
            : this.db.prepare("DELETE FROM members WHERE share_id = ? AND user_id = ? AND accepted_at IS NULL").run(shareId, userId);
        // What happened before they came is no news.
        if (changes && accept) for (const channel of [ "email", "bell" ] as const) this.writeNoticed(userId, channel, new Map([ [ shareId, row.seq ] ]));
        if (changes) this.notifyUsers(audience);
        return changes > 0;
    }

    changesSince(userId: number, shareId: string, since: number): { seq: number; changes: Change[] } {
        const { row } = this.requireShare(userId, shareId);
        // A first pull has nothing to delete.
        const rows = this.db.prepare(`SELECT key, deleted, data, content_id, modified FROM entities
            WHERE share_id = ? AND seq > ? ${since > 0 ? "" : "AND deleted = 0"} ORDER BY seq, key`)
            .all(shareId, since) as { key: string; deleted: number; data: string | null; content_id: string | null; modified: string }[];
        return {
            seq: row.seq,
            changes: rows.map((change) => ({
                key: change.key,
                deleted: !!change.deleted,
                data: change.data ? JSON.parse(change.data) as Record<string, unknown> : null,
                contentId: change.content_id,
                modified: change.modified
            }))
        };
    }

    /**
     * Stores a batch of changes as one step. `baseSeq` is the step the sender has seen: when others pushed
     * since, the batch is refused, so that the sender takes their changes first and none is lost.
     */
    push(userId: number, shareId: string, baseSeq: number, changes: Change[]): { seq: number } {
        const { row, role } = this.requireShare(userId, shareId);
        if (role === "read") throw new CollaborationError(403, "You can read this note but not change it.");
        for (const change of changes) checkChange(change);

        const seq = this.db.transaction(() => {
            const current = (this.db.prepare("SELECT seq FROM shares WHERE id = ?").get(shareId) as { seq: number }).seq;
            if (current !== baseSeq) throw new CollaborationError(409, "Someone else changed this share first.");
            if (!changes.length) return current;
            // The first push brings what the owner had already, which the invitation told of.
            if (current > 0) this.recordEdits(userId, shareId, current + 1, changes);
            const hasContent = this.db.prepare("SELECT 1 FROM contents WHERE share_id = ? AND content_id = ?");
            const upsert = this.db.prepare(`INSERT INTO entities (share_id, key, seq, deleted, data, content_id, modified) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(share_id, key) DO UPDATE SET seq = excluded.seq, deleted = excluded.deleted, data = excluded.data,
                    content_id = excluded.content_id, modified = excluded.modified`);
            for (const change of changes) {
                const contentId = change.deleted ? null : change.contentId;
                if (contentId && !hasContent.get(shareId, contentId)) throw new CollaborationError(422, "A content was not uploaded.");
                upsert.run(shareId, change.key, current + 1, change.deleted ? 1 : 0,
                    change.deleted || !change.data ? null : JSON.stringify(change.data), contentId, change.modified);
            }
            const root = changes.find((change) => change.key === `note:${row.root_note_id}`);
            if (typeof root?.data?.title === "string") {
                this.db.prepare("UPDATE shares SET title = ? WHERE id = ?").run(root.data.title.slice(0, 300), shareId);
            }
            this.db.prepare("UPDATE shares SET seq = ? WHERE id = ?").run(current + 1, shareId);
            this.db.prepare(`DELETE FROM contents WHERE share_id = ? AND created_at < ? AND content_id NOT IN
                (SELECT content_id FROM entities WHERE share_id = ? AND content_id IS NOT NULL)`)
                .run(shareId, Date.now() - UPLOAD_GRACE_MS, shareId);
            return current + 1;
        }).immediate();
        if (changes.length) this.notifyShare(shareId, userId);
        return { seq };
    }

    /** What others changed in the shares of a person since the last notice through `channel`. */
    pendingChanges(userId: number, channel: NoticeChannel): PendingChanges {
        const people = this.activePeople();
        const changes: NoteChange[] = [];
        const reached = new Map<string, number>();
        for (const { id, rootNoteId, title: rootTitle, seq } of this.listShares(userId)) {
            const noticed = this.db.prepare("SELECT seq FROM noticed_shares WHERE share_id = ? AND user_id = ? AND channel = ?").get(id, userId, channel) as { seq: number } | undefined;
            const since = noticed?.seq ?? 0;
            if (since >= seq) continue;
            reached.set(id, seq);
            // Only the edits that led to how the note is now: a deleted note tells who deleted it.
            const rows = this.db.prepare(`SELECT note_edits.*, json_extract(entities.data, '$.title') AS note_title FROM note_edits
                JOIN entities ON entities.share_id = note_edits.share_id AND entities.key = 'note:' || note_edits.note_id AND entities.deleted = note_edits.deleted
                WHERE note_edits.share_id = ? AND note_edits.seq > ? AND author_id != ? ORDER BY note_edits.seq, note_edits.rowid`).all(id, since, userId) as EditRow[];
            const byNote = new Map<string, NoteChange>();
            for (const row of rows) {
                const change = byNote.get(row.note_id) ?? {
                    noteId: row.note_id, title: row.note_title ?? row.title, kind: row.deleted ? "deleted" : "changed", authors: [], rootNoteId, rootTitle
                };
                if (!row.deleted && row.added_seq > since) change.kind = "added";
                const name = people.get(row.author_id)?.name;
                if (name) change.authors.push(name);
                byNote.set(row.note_id, change);
            }
            changes.push(...byNote.values());
        }
        return { changes, reached };
    }

    /** Remembers what a person was told of. `sentAt` is `null` when the changes were passed over without a notice. */
    markNoticed(userId: number, channel: NoticeChannel, reached: PendingChanges["reached"], sentAt: number | null) {
        this.db.transaction(() => {
            this.writeNoticed(userId, channel, reached);
            if (sentAt !== null) {
                this.db.prepare("INSERT INTO notices (user_id, channel, sent_at) VALUES (?, ?, ?) ON CONFLICT(user_id, channel) DO UPDATE SET sent_at = excluded.sent_at")
                    .run(userId, channel, sentAt);
            }
        })();
    }

    /** When the last notice through `channel` went to the person, or 0. */
    lastNoticeAt(userId: number, channel: NoticeChannel): number {
        const row = this.db.prepare("SELECT sent_at FROM notices WHERE user_id = ? AND channel = ?").get(userId, channel) as { sent_at: number } | undefined;
        return row?.sent_at ?? 0;
    }

    /** Has the Trilium of a person ask for news. */
    wakeUser(userId: number) {
        this.notifyUsers([ userId ]);
    }

    /** The contents of `ids` that the share doesn't hold, which the sender uploads before its push. */
    missingContents(userId: number, shareId: string, ids: string[]): string[] {
        this.requireShare(userId, shareId);
        const has = this.db.prepare("UPDATE contents SET created_at = ? WHERE share_id = ? AND content_id = ?");
        return [ ...new Set(ids) ].filter((id) => has.run(Date.now(), shareId, id).changes === 0);
    }

    putContent(userId: number, shareId: string, contentId: string, content: Buffer) {
        const { role } = this.requireShare(userId, shareId);
        if (role === "read") throw new CollaborationError(403, "You can read this note but not change it.");
        if (!CONTENT_ID.test(contentId)) throw new CollaborationError(400, "Bad content ID.");
        // A content ID is a hash of its content, so one that is stored never changes.
        this.db.prepare("INSERT INTO contents (share_id, content_id, content, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(share_id, content_id) DO NOTHING")
            .run(shareId, contentId, content, Date.now());
    }

    getContent(userId: number, shareId: string, contentId: string): Buffer {
        this.requireShare(userId, shareId);
        const row = this.db.prepare("SELECT content FROM contents WHERE share_id = ? AND content_id = ?").get(shareId, contentId) as { content: Buffer } | undefined;
        if (!row) throw new CollaborationError(404, "No such content.");
        return row.content;
    }

    listComments(userId: number, shareId: string, noteId: string): Comment[] {
        const { role } = this.requireShare(userId, shareId);
        const people = this.activePeople();
        const rows = this.db.prepare("SELECT * FROM comments WHERE share_id = ? AND note_id = ? ORDER BY created_at, rowid").all(shareId, noteId) as CommentRow[];
        return rows.map((row) => ({
            id: row.id,
            noteId: row.note_id,
            authorId: row.author_id,
            authorName: people.get(row.author_id)?.name ?? row.author_name,
            text: row.text,
            createdAt: row.created_at,
            canDelete: role === "owner" || row.author_id === userId
        }));
    }

    /** Adds a comment to a note of the share. Everyone in the share can, also with read access. */
    addComment(userId: number, shareId: string, noteId: string, text: string) {
        this.requireShare(userId, shareId);
        const trimmed = text.trim();
        if (!trimmed) throw new CollaborationError(400, "Write a comment first.");
        if (trimmed.length > MAX_COMMENT_LENGTH) throw new CollaborationError(400, "This comment is too long.");
        if (!this.db.prepare("SELECT 1 FROM entities WHERE share_id = ? AND key = ? AND deleted = 0").get(shareId, `note:${noteId}`)) {
            throw new CollaborationError(404, "This note isn't shared.");
        }
        this.db.prepare("INSERT INTO comments (id, share_id, note_id, author_id, author_name, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(randomBytes(12).toString("hex"), shareId, noteId, userId, this.activePeople().get(userId)?.name ?? "", trimmed, Date.now());
        this.notifyShare(shareId);
    }

    /** Deletes a comment, which its author and the owner of the share can. */
    deleteComment(userId: number, shareId: string, commentId: string) {
        const { role } = this.requireShare(userId, shareId);
        const { changes } = this.db.prepare(`DELETE FROM comments WHERE share_id = ? AND id = ? ${role === "owner" ? "" : "AND author_id = ?"}`)
            .run(...(role === "owner" ? [ shareId, commentId ] : [ shareId, commentId, userId ]));
        if (!changes) throw new CollaborationError(404, "No such comment.");
        this.notifyShare(shareId);
    }

    /**
     * Takes a deleted account out of every share. What they owned goes to the person who could edit it
     * first, so that a team keeps its folder. Without one, the share ends.
     */
    removeUser(userId: number) {
        const audiences = new Set<number>();
        const active = this.activePeople();
        this.db.transaction(() => {
            const joined = this.db.prepare("SELECT shares.* FROM shares JOIN members ON members.share_id = shares.id WHERE members.user_id = ?").all(userId) as ShareRow[];
            for (const row of joined) audiences.add(row.owner_id);
            this.db.prepare("DELETE FROM members WHERE user_id = ?").run(userId);
            this.db.prepare("DELETE FROM noticed_shares WHERE user_id = ?").run(userId);
            this.db.prepare("DELETE FROM notices WHERE user_id = ?").run(userId);
            for (const row of this.db.prepare("SELECT * FROM shares WHERE owner_id = ?").all(userId) as ShareRow[]) {
                for (const id of this.audience(row)) audiences.add(id);
                const writers = (this.db.prepare("SELECT user_id FROM members WHERE share_id = ? AND role = 'write' AND accepted_at IS NOT NULL ORDER BY accepted_at").all(row.id) as { user_id: number }[])
                    .map((member) => member.user_id);
                const heir = writers.find((id) => active.has(id));
                if (heir === undefined) {
                    this.db.prepare("DELETE FROM shares WHERE id = ?").run(row.id);
                } else {
                    this.db.prepare("UPDATE shares SET owner_id = ? WHERE id = ?").run(heir, row.id);
                    this.db.prepare("DELETE FROM members WHERE share_id = ? AND user_id = ?").run(row.id, heir);
                }
            }
        })();
        this.notifyUsers(audiences);
    }

    version(userId: number): number {
        return this.versions.get(userId) ?? this.firstVersion;
    }

    /** Resolves when something changed for the person since `version`, or after `timeoutMs`. */
    waitForChange(userId: number, version: number, timeoutMs: number, signal?: AbortSignal): Promise<number> {
        if (this.version(userId) !== version) return Promise.resolve(this.version(userId));
        return new Promise((resolve) => {
            const entry = {
                userId,
                wake: () => {
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", entry.wake);
                    this.waiting.delete(entry);
                    resolve(this.version(userId));
                }
            };
            const timer = setTimeout(entry.wake, timeoutMs);
            signal?.addEventListener("abort", entry.wake);
            this.waiting.add(entry);
        });
    }

    /** Notes which notes a push changes, and who did it. Runs before the entities are written, to compare with them. */
    private recordEdits(userId: number, shareId: string, seq: number, changes: Change[]) {
        const stored = this.db.prepare("SELECT data, content_id, deleted FROM entities WHERE share_id = ? AND key = ?");
        const edits = new Map<string, { kind: NoteChange["kind"]; title: string }>();
        for (const change of changes) {
            const kind = change.key.slice(0, change.key.indexOf(":")), id = change.key.slice(kind.length + 1);
            const row = stored.get(shareId, change.key) as { data: string | null; content_id: string | null; deleted: number } | undefined;
            const before = row?.deleted ? undefined : row;
            const previous = before?.data ? JSON.parse(before.data) as Record<string, unknown> : null;
            if (kind === "note") {
                if (change.deleted && !before) continue;
                if (before && !change.deleted && before.data === JSON.stringify(change.data)) continue;
                const title = change.data?.title ?? previous?.title;
                edits.set(id, { kind: change.deleted ? "deleted" : before ? "changed" : "added", title: typeof title === "string" ? title.slice(0, 300) : "" });
                continue;
            }
            // Trilium itself deletes attachments that a note no longer uses, and the order of notes is no change of a note.
            if (kind === "branch" || (change.deleted && kind !== "attribute")) continue;
            if (before && !change.deleted && before.data === JSON.stringify(change.data) && before.content_id === change.contentId) continue;
            const data = change.data ?? previous;
            const noteId = kind === "content" ? id : kind === "attribute" ? data?.noteId : data?.ownerId;
            if (typeof noteId === "string" && !edits.has(noteId)) edits.set(noteId, { kind: "changed", title: "" });
        }
        const write = this.db.prepare(`INSERT INTO note_edits (share_id, note_id, author_id, seq, added_seq, deleted, title) VALUES (@shareId, @noteId, @userId, @seq, @addedSeq, @deleted, @title)
            ON CONFLICT(share_id, note_id, author_id) DO UPDATE SET seq = excluded.seq,
                added_seq = CASE @kind WHEN 'added' THEN excluded.added_seq ELSE added_seq END,
                deleted = CASE @kind WHEN 'changed' THEN deleted ELSE excluded.deleted END,
                title = CASE excluded.title WHEN '' THEN title ELSE excluded.title END`);
        for (const [ noteId, { kind, title } ] of edits) {
            write.run({ shareId, noteId, userId, seq, title, kind, addedSeq: kind === "added" ? seq : 0, deleted: kind === "deleted" ? 1 : 0 });
        }
    }

    private writeNoticed(userId: number, channel: NoticeChannel, reached: PendingChanges["reached"]) {
        const write = this.db.prepare("INSERT INTO noticed_shares (share_id, user_id, channel, seq) VALUES (?, ?, ?, ?) ON CONFLICT(share_id, user_id, channel) DO UPDATE SET seq = excluded.seq");
        for (const [ shareId, seq ] of reached) write.run(shareId, userId, channel, seq);
    }

    private activePeople(): Map<number, Person> {
        return new Map(this.people.listActive().map((person) => [ person.id, person ]));
    }

    private roleOf(row: ShareRow, userId: number): ShareView["role"] | null {
        if (row.owner_id === userId) return "owner";
        const member = this.db.prepare("SELECT role FROM members WHERE share_id = ? AND user_id = ? AND accepted_at IS NOT NULL").get(row.id, userId) as { role: AccessRole } | undefined;
        return member?.role ?? null;
    }

    private requireShare(userId: number, shareId: string) {
        const row = this.db.prepare("SELECT * FROM shares WHERE id = ?").get(shareId) as ShareRow | undefined;
        const role = row && this.roleOf(row, userId);
        // The same answer for a share that doesn't exist and one of other people.
        if (!row || !role) throw new CollaborationError(404, "No such share.");
        return { row, role };
    }

    private requireOwned(userId: number, shareId: string): ShareRow {
        const { row, role } = this.requireShare(userId, shareId);
        if (role !== "owner") throw new CollaborationError(403, "Only the person who shared this note can change who sees it.");
        return row;
    }

    private requireView(userId: number, shareId: string): ShareView {
        const { row, role } = this.requireShare(userId, shareId);
        return this.view(row, role, this.activePeople());
    }

    private view(row: ShareRow, role: ShareView["role"], people: Map<number, Person>): ShareView {
        const members = this.db.prepare("SELECT user_id, role, accepted_at FROM members WHERE share_id = ? ORDER BY invited_at, user_id").all(row.id) as { user_id: number; role: AccessRole; accepted_at: number | null }[];
        return {
            id: row.id,
            rootNoteId: row.root_note_id,
            title: row.title,
            seq: row.seq,
            role,
            owner: this.ownerOf(row, people),
            members: members.flatMap((member) => {
                const person = people.get(member.user_id);
                return person ? [ { ...person, role: member.role, accepted: member.accepted_at !== null } ] : [];
            })
        };
    }

    private ownerOf(row: ShareRow, people: Map<number, Person>): Person {
        return people.get(row.owner_id) ?? { id: row.owner_id, name: "", email: "" };
    }

    /** `known` are the people in the share already, who stay in it also when they are no longer listed. */
    private checkAccess(userId: number, access: Access, known: ReadonlySet<number> = new Set()) {
        const active = this.activePeople();
        const invitable = new Set(this.people.listInvitable().map((person) => person.id));
        const seen = new Set<number>();
        for (const { id, role } of access) {
            if (!active.has(id) || !(invitable.has(id) || known.has(id)) || id === userId || seen.has(id)) throw new CollaborationError(400, "Pick people from the organization.");
            if (role !== "read" && role !== "write") throw new CollaborationError(400, "Pick read or write for each person.");
            seen.add(id);
        }
    }

    private writeMembers(shareId: string, access: Access) {
        const insert = this.db.prepare("INSERT INTO members (share_id, user_id, role, invited_at) VALUES (?, ?, ?, ?) ON CONFLICT(share_id, user_id) DO UPDATE SET role = excluded.role");
        for (const { id, role } of access) insert.run(shareId, id, role, Date.now());
    }

    /** Everyone whom a change of the share concerns. */
    private audience(row: ShareRow): Set<number> {
        const ids = (this.db.prepare("SELECT user_id FROM members WHERE share_id = ?").all(row.id) as { user_id: number }[]).map((member) => member.user_id);
        return new Set([ row.owner_id, ...ids ]);
    }

    private notifyShare(shareId: string, exceptUserId?: number) {
        const row = this.db.prepare("SELECT * FROM shares WHERE id = ?").get(shareId) as ShareRow | undefined;
        if (!row) return;
        const audience = this.audience(row);
        if (exceptUserId !== undefined) audience.delete(exceptUserId);
        this.notifyUsers(audience);
    }

    private notifyUsers(userIds: Iterable<number>) {
        const ids = new Set(userIds);
        for (const id of ids) this.versions.set(id, this.version(id) + 1);
        this.wake((userId) => ids.has(userId));
    }

    private wake(isConcerned: (userId: number) => boolean) {
        for (const entry of [ ...this.waiting ]) if (isConcerned(entry.userId)) entry.wake();
    }
}

function checkChange(change: Change) {
    const isValid = CHANGE_KEY.test(change.key)
        && typeof change.deleted === "boolean"
        && typeof change.modified === "string" && change.modified.length <= 40
        && (change.data === null || (typeof change.data === "object" && !Array.isArray(change.data)))
        && (change.contentId === null || (typeof change.contentId === "string" && CONTENT_ID.test(change.contentId)));
    if (!isValid) throw new CollaborationError(400, "Bad change.");
}
