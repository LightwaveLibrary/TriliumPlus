import { getSql } from "@triliumnext/core";

/** What this instance knows of a share: the step of the gateway that its notes are at. */
export interface ShareState {
    shareId: string;
    rootNoteId: string;
    seq: number;
}

/** The hash of each entity of a share, as this instance and the gateway last agreed on it. */
export type Base = Map<string, string>;

/**
 * Creates the tables of this service. They are left out of the schema and of sync, since they
 * describe this instance alone and only a Trilium behind the gateway has them.
 */
export function createTables() {
    const sql = getSql();
    sql.execute(/*sql*/`CREATE TABLE IF NOT EXISTS collaboration_shares (
        shareId TEXT PRIMARY KEY NOT NULL,
        rootNoteId TEXT NOT NULL,
        seq INTEGER NOT NULL
    )`);
    sql.execute(/*sql*/`CREATE TABLE IF NOT EXISTS collaboration_entities (
        shareId TEXT NOT NULL,
        key TEXT NOT NULL,
        hash TEXT NOT NULL,
        PRIMARY KEY (shareId, key)
    )`);
    // Contents on their way in, so that a large folder doesn't have to fit in memory.
    sql.execute(/*sql*/`CREATE TABLE IF NOT EXISTS collaboration_contents (
        contentId TEXT PRIMARY KEY NOT NULL,
        content BLOB NOT NULL
    )`);
    sql.execute("DELETE FROM collaboration_contents");
    createWrittenByOthersTable();
}

/**
 * Lists the notes whose content came from other people. It outlives the share, since the code of another
 * person stays that when the share ends.
 */
function createWrittenByOthersTable() {
    const sql = getSql();
    if (sql.getValue("SELECT 1 FROM sqlite_master WHERE name = 'collaboration_written_by_others'")) {
        return;
    }
    sql.execute(/*sql*/`CREATE TABLE collaboration_written_by_others (
        noteId TEXT PRIMARY KEY NOT NULL
    )`);
    // It isn't known who wrote the notes that were shared before there was a list.
    sql.execute(/*sql*/`INSERT OR IGNORE INTO collaboration_written_by_others (noteId)
        SELECT substr(key, 6) FROM collaboration_entities WHERE key LIKE 'note:%'`);
}

export function markWrittenByOthers(noteId: string) {
    getSql().execute(
        "INSERT OR IGNORE INTO collaboration_written_by_others (noteId) VALUES (?)", [ noteId ]);
}

export function isWrittenByOthers(noteId: string) {
    return !!getSql().getValue(
        "SELECT 1 FROM collaboration_written_by_others WHERE noteId = ?", [ noteId ]);
}

export function getShareStates() {
    return getSql().getRows<ShareState>("SELECT * FROM collaboration_shares");
}

export function saveShareState({ shareId, rootNoteId, seq }: ShareState) {
    getSql().execute(/*sql*/`INSERT INTO collaboration_shares (shareId, rootNoteId, seq)
        VALUES (?, ?, ?) ON CONFLICT (shareId) DO UPDATE SET seq = excluded.seq`,
    [ shareId, rootNoteId, seq ]);
}

export function deleteShareState(shareId: string) {
    getSql().execute("DELETE FROM collaboration_shares WHERE shareId = ?", [ shareId ]);
    getSql().execute("DELETE FROM collaboration_entities WHERE shareId = ?", [ shareId ]);
}

export function loadBase(shareId: string): Base {
    return new Map(getSql()
        .getRows<{ key: string; hash: string }>(
            "SELECT key, hash FROM collaboration_entities WHERE shareId = ?", [ shareId ])
        .map(({ key, hash }) => [ key, hash ]));
}

/** Writes the entries of `next` that differ from `previous`, which the table holds. */
export function saveBase(shareId: string, previous: Base, next: Base) {
    const sql = getSql();
    for (const [ key, hash ] of next) {
        if (previous.get(key) !== hash) {
            sql.execute(/*sql*/`INSERT INTO collaboration_entities (shareId, key, hash)
                VALUES (?, ?, ?) ON CONFLICT (shareId, key) DO UPDATE SET hash = excluded.hash`,
            [ shareId, key, hash ]);
        }
    }
    for (const key of previous.keys()) {
        if (!next.has(key)) {
            sql.execute("DELETE FROM collaboration_entities WHERE shareId = ? AND key = ?",
                [ shareId, key ]);
        }
    }
}

/** The notes that belong to other shares than `shareId`. */
export function getNoteIdsOfOtherShares(shareId: string) {
    const sql = getSql();
    return new Set([
        ...sql.getColumn<string>(/*sql*/`SELECT substr(key, 6) FROM collaboration_entities
            WHERE shareId != ? AND key LIKE 'note:%'`, [ shareId ]),
        ...sql.getColumn<string>(
            "SELECT rootNoteId FROM collaboration_shares WHERE shareId != ?", [ shareId ])
    ]);
}

export function stashContent(contentId: string, content: Uint8Array) {
    getSql().execute("INSERT OR IGNORE INTO collaboration_contents (contentId, content) VALUES (?, ?)",
        [ contentId, content ]);
}

export function hasStashedContent(contentId: string) {
    return !!getSql().getValue(
        "SELECT 1 FROM collaboration_contents WHERE contentId = ?", [ contentId ]);
}

export function getStashedContent(contentId: string) {
    return getSql().getValue<Uint8Array | null>(
        "SELECT content FROM collaboration_contents WHERE contentId = ?", [ contentId ]);
}

export function clearStash() {
    getSql().execute("DELETE FROM collaboration_contents");
}
