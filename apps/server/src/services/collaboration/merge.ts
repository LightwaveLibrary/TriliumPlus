import type { Change } from "./hub_client.js";
import { type Entry, hashEntry, type Snapshot } from "./snapshot.js";
import type { Base } from "./state.js";

/** What to do with the changes of the others, given what changed here meanwhile. */
export interface MergePlan {
    /** Changes to write here. */
    apply: Change[];
    /** Changes that lose against a newer one from here, which is sent afterwards. */
    overruled: Change[];
    /** Entities that others deleted and that stay, since somebody here worked on them. */
    restoredKeys: Set<string>;
    /** Notes whose text or file here differs from the shared one and gets replaced. */
    replacedNoteIds: Set<string>;
}

/**
 * Merges the changes of others into the state of this instance. A change on one side alone always
 * goes through. When both sides changed the same entity, the later change wins, except that a note
 * somebody worked on isn't deleted.
 */
export function planMerge(changes: Change[], local: Snapshot, base: Base): MergePlan {
    const plan: MergePlan = {
        apply: [], overruled: [], restoredKeys: new Set(), replacedNoteIds: new Set()
    };
    const keptNoteIds = findKeptNoteIds(changes, local, base);

    for (const change of changes) {
        const { key } = change;
        const entry = local.entries.get(key);
        if (change.deleted) {
            if (entry && getNoteIds(key, entry).every((noteId) => keptNoteIds.has(noteId))) {
                plan.restoredKeys.add(key);
            } else {
                plan.apply.push(change);
            }
            continue;
        }

        const isChangedHere = entry?.hash !== base.get(key);
        const isSame = entry?.hash === hashEntry(change.data, change.contentId);
        if (isSame || !isChangedHere) {
            plan.apply.push(change);
        } else if (!entry || entry.modified > change.modified) {
            // Without an entry, somebody deleted it here, and the deletion is sent.
            plan.overruled.push(change);
        } else {
            plan.apply.push(change);
            if (key.startsWith("content:")) {
                plan.replacedNoteIds.add(key.slice("content:".length));
            }
        }
    }
    return plan;
}

/** The changes to send so that the others get what `local` holds. */
export function findOutgoing(local: Snapshot, base: Base, now: string): Change[] {
    const changes: Change[] = [];
    for (const { hash, ...entry } of local.entries.values()) {
        if (base.get(entry.key) !== hash) {
            changes.push({ ...entry, deleted: false });
        }
    }
    for (const key of base.keys()) {
        if (!local.entries.has(key) && !isFrozen(key, local)) {
            changes.push({ key, deleted: true, data: null, contentId: null, modified: now });
        }
    }
    return changes;
}

/** The keys of `base` that differ here, which a person with read access has to get back. */
export function findDrift(local: Snapshot, base: Base) {
    return new Set([ ...base ]
        .filter(([ key, hash ]) => local.entries.get(key)?.hash !== hash && !isFrozen(key, local))
        .map(([ key ]) => key));
}

/**
 * The entities of a protected note are missing in the snapshot, but they aren't deleted. An
 * attribute or attachment doesn't tell its note, so with any protected note, none is.
 */
function isFrozen(key: string, { frozenNoteIds }: Snapshot) {
    const [ kind, id ] = splitKey(key);
    if (kind === "attribute" || kind === "attachment") {
        return frozenNoteIds.size > 0;
    }
    return kind !== "branch" && frozenNoteIds.has(id);
}

/** Notes that others deleted while they or something below them changed here. */
function findKeptNoteIds(changes: Change[], local: Snapshot, base: Base) {
    const deletedNoteIds = new Set(changes
        .filter(({ key, deleted }) => deleted && key.startsWith("note:"))
        .map(({ key }) => key.slice("note:".length)));
    const keptNoteIds = new Set<string>();
    if (!deletedNoteIds.size) {
        return keptNoteIds;
    }

    const parentNoteIds = new Map<string, string[]>();
    for (const key of local.entries.keys()) {
        const [ kind, id ] = splitKey(key);
        if (kind === "branch") {
            const [ parentNoteId, noteId ] = id.split("/");
            parentNoteIds.set(noteId, [ ...parentNoteIds.get(noteId) ?? [], parentNoteId ]);
        }
    }

    const keep = (noteId: string) => {
        if (keptNoteIds.has(noteId)) {
            return;
        }
        keptNoteIds.add(noteId);
        for (const parentNoteId of parentNoteIds.get(noteId) ?? []) {
            keep(parentNoteId);
        }
    };
    for (const [ key, { hash } ] of local.entries) {
        const [ kind, noteId ] = splitKey(key);
        if ((kind === "note" || kind === "content") && base.get(key) !== hash) {
            keep(noteId);
        }
    }
    return keptNoteIds;
}

/** The notes that have to stay for the entity to stay. */
function getNoteIds(key: string, { data }: Entry): string[] {
    const [ kind, id ] = splitKey(key);
    switch (kind) {
        case "branch": return id.split("/");
        case "attribute": return [ String(data.noteId) ];
        case "attachment": return [ String(data.ownerId) ];
        default: return [ id ];
    }
}

export function splitKey(key: string): [ kind: string, id: string ] {
    const index = key.indexOf(":");
    return [ key.slice(0, index), key.slice(index + 1) ];
}
