import { COLLABORATION_LABEL, type CollaborationRole } from "@triliumnext/commons";
import {
    BAttribute, BBranch, becca, cls, date_utils, getLog, getSql
} from "@triliumnext/core";
import { t } from "i18next";

import { applyChanges, emitWritten, sanitizeContent } from "./apply.js";
import { type Change, type HubClient, HubError, type HubShare } from "./hub_client.js";
import { findDrift, findOutgoing, type MergePlan, planMerge } from "./merge.js";
import {
    hashEntry, LOCAL_ATTRIBUTE_PREFIX, type Snapshot, takeSnapshot
} from "./snapshot.js";
import {
    type Base, clearStash, deleteShareState, getNoteIdsOfOtherShares, getShareStates,
    getStashedContent, hasStashedContent, loadBase, markWrittenByOthers, saveBase,
    saveShareState, type ShareState, stashContent
} from "./state.js";

/** The color that a shared folder gets, which sets it apart from the personal ones. */
export const SHARED_COLOR = "#4d99e6";

/** How often a cycle starts over since others changed the share at the same time. */
const MAX_ATTEMPTS = 10;

/** The outcome of a cycle that found the root of the share gone on this instance. */
export type SyncOutcome = "done" | "root-deleted";

/**
 * Brings one share up to date: takes the changes of the others, then sends the ones made here. A
 * person with read access sends none, and gets back what they changed.
 */
export async function syncShare(hub: HubClient, share: HubShare): Promise<SyncOutcome> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const state = getShareStates().find(({ shareId }) => shareId === share.id)
            ?? { shareId: share.id, rootNoteId: share.rootNoteId, seq: 0 };
        const base = loadBase(share.id);
        const hasRoot = base.has(`note:${share.rootNoteId}`);
        const root = becca.getNote(share.rootNoteId);
        if ((hasRoot || share.role === "owner") && !root) {
            return "root-deleted";
        }
        if (root?.isProtected) {
            return "done";
        }

        const { seq, changes } = await pull(hub, share, state, base);
        if (!hasRoot && share.role !== "owner"
            && !changes.some(({ key }) => key === `note:${share.rootNoteId}`)) {
            // The Trilium of the owner hasn't sent the notes yet.
            return "done";
        }
        await fetchContents(hub, share, base, changes);

        const outgoing = inTransaction(() => merge(share, { ...state, seq }, changes));
        if (!outgoing.length) {
            return "done";
        }
        try {
            await push(hub, share, seq, outgoing);
            return "done";
        } catch (e) {
            // Others were faster (409), or a content was cleaned up between two steps (422).
            if (!(e instanceof HubError) || (e.status !== 409 && e.status !== 422)) {
                throw e;
            }
        }
    }
    throw new Error(`Share '${share.id}' keeps changing.`);
}

/** Drops a share that ended. Its notes stay with the owner and go from everybody else. */
export function forgetShare({ shareId, rootNoteId }: ShareState) {
    inTransaction(() => {
        const role = becca.attributes[markerId(shareId)]?.value;
        deleteShareState(shareId);
        const root = becca.getNote(rootNoteId);
        if (role === "owner") {
            becca.attributes[markerId(shareId)]?.markAsDeleted();
            const color = becca.attributes[colorId(shareId)];
            if (color?.value === SHARED_COLOR) {
                color.markAsDeleted();
            }
        } else if (role) {
            root?.deleteNote();
        }
    });
}

/** Marks the root of a share, so that the client shows it as one and with the role of the user. */
export function markRoot(shareId: string, rootNoteId: string, role: CollaborationRole) {
    const root = becca.getNoteOrThrow(rootNoteId);
    const marker = becca.attributes[markerId(shareId)];
    if (marker?.value !== role) {
        if (!marker && !root.hasOwnedLabel("color")) {
            writeLabel(colorId(shareId), rootNoteId, "color", SHARED_COLOR, false);
        }
        writeLabel(markerId(shareId), rootNoteId, COLLABORATION_LABEL, role, true);
    }
}

export function markerId(shareId: string) {
    return `${LOCAL_ATTRIBUTE_PREFIX}${shareId}`;
}

function colorId(shareId: string) {
    return `${LOCAL_ATTRIBUTE_PREFIX}color${shareId}`;
}

function writeLabel(
    attributeId: string, noteId: string, name: string, value: string, isInheritable: boolean
) {
    const existing = becca.attributes[attributeId];
    const label = existing ?? new BAttribute({
        attributeId, noteId, type: "label", name, value, isInheritable, position: 0
    });
    label.value = value;
    label.save();
    emitWritten("attributes", label);
}

/** Gets what others changed, with what a person with read access has to get back. */
async function pull(hub: HubClient, share: HubShare, { seq: since }: ShareState, base: Base) {
    const { seq, changes } = await hub.getChanges(share.id, since);
    if (share.role !== "read") {
        return { seq, changes };
    }

    const drift = findDrift(snapshotOf(share, base), base);
    if (!drift.size) {
        return { seq, changes };
    }
    const everything = await hub.getChanges(share.id, 0);
    const incomingKeys = new Set(changes.map(({ key }) => key));
    return {
        // What is newer in `everything` comes again with the next run.
        seq,
        changes: [
            ...changes,
            ...everything.changes.filter(({ key }) => drift.has(key) && !incomingKeys.has(key))
        ]
    };
}

async function fetchContents(hub: HubClient, share: HubShare, base: Base, changes: Change[]) {
    const { entries } = snapshotOf(share, base);
    for (const { key, contentId } of changes) {
        if (contentId && entries.get(key)?.contentId !== contentId
            && !hasStashedContent(contentId)) {
            stashContent(contentId, await hub.getContent(share.id, contentId));
        }
    }
}

/** Writes the changes of others here, and returns the ones to send. */
function merge(share: HubShare, state: ShareState, changes: Change[]): Change[] {
    const { id: shareId, rootNoteId, role } = share;
    const previousBase = loadBase(shareId);
    const base = new Map(previousBase);
    const before = snapshotOf(share, base);
    const isKnown = role === "owner" || markerId(shareId) in becca.attributes || base.size > 0;
    const noteIds = new Set([
        ...[ ...base.keys(), ...isKnown ? before.entries.keys() : [] ]
            .filter((key) => key.startsWith("note:")).map((key) => key.slice("note:".length))
    ]);

    const plan = role === "read"
        ? planRestore(changes, before) : planMerge(changes, before, base);
    keepReplacedContents(plan, before, noteIds);
    applyChanges(plan.apply, { rootNoteId, noteIds, getContent: getStashedContent });
    if (!noteIds.has(rootNoteId)) {
        throw new Error(`Another note has the ID '${rootNoteId}' of the shared one.`);
    }
    if (!isPlaced(rootNoteId)) {
        placeRoot(rootNoteId);
    }
    markRoot(shareId, rootNoteId, role);

    const after = snapshotOf(share, new Map([ ...noteIds ].map((id) => [ `note:${id}`, "" ])));
    for (const { key } of plan.apply) {
        const entry = after.entries.get(key);
        if (entry) {
            base.set(key, entry.hash);
        } else {
            base.delete(key);
        }
    }
    for (const { key, data, contentId } of plan.overruled) {
        base.set(key, hashEntry(data, contentId));
    }
    for (const key of plan.restoredKeys) {
        base.delete(key);
    }
    saveBase(shareId, previousBase, base);
    saveShareState(state);
    clearStash();
    return role === "read" ? [] : findOutgoing(after, base, date_utils.utcNowDateTime());
}

/** With read access, what the gateway holds always wins. */
function planRestore(changes: Change[], before: Snapshot): MergePlan {
    return {
        apply: changes,
        overruled: [],
        restoredKeys: new Set(),
        replacedNoteIds: new Set(changes
            .filter(({ key, contentId, deleted }) => !deleted && key.startsWith("content:")
                && before.entries.has(key) && before.entries.get(key)?.contentId !== contentId)
            .map(({ key }) => key.slice("content:".length)))
    };
}

/** Keeps each version that loses against another one as a revision of its note. */
function keepReplacedContents(
    { overruled, replacedNoteIds }: MergePlan, before: Snapshot, noteIds: ReadonlySet<string>
) {
    for (const noteId of replacedNoteIds) {
        if (noteIds.has(noteId)) {
            becca.getNote(noteId)?.saveRevision({ description: t("collaboration.revision-mine") });
        }
    }
    for (const { key, contentId } of overruled) {
        const content = contentId && key.startsWith("content:") && before.entries.has(key)
            ? getStashedContent(contentId) : null;
        const note = content && becca.getNote(key.slice("content:".length));
        if (content && note && noteIds.has(note.noteId)) {
            const ownContent = note.getContent();
            // The user can restore this version later.
            markWrittenByOthers(note.noteId);
            note.setContent(sanitizeContent(note, content));
            note.saveRevision({ description: t("collaboration.revision-theirs") });
            note.setContent(ownContent);
        }
    }
}

async function push(hub: HubClient, share: HubShare, baseSeq: number, changes: Change[]) {
    const contentIds = changes.flatMap(({ contentId }) => contentId ?? []);
    if (contentIds.length) {
        for (const contentId of await hub.getMissingContents(share.id, contentIds)) {
            const content = getSql().getValue<string | Uint8Array | null | undefined>(
                "SELECT content FROM blobs WHERE blobId = ?", [ contentId ]);
            // Without it, the content was replaced since, and the push gets the status 422.
            if (content !== undefined && content !== null) {
                await hub.putContent(share.id, contentId,
                    typeof content === "string" ? new TextEncoder().encode(content) : content);
            }
        }
    }

    const { seq } = await hub.push(share.id, baseSeq, changes);
    inTransaction(() => {
        const previous = loadBase(share.id);
        const base = new Map(previous);
        for (const { key, deleted, data, contentId } of changes) {
            if (deleted) {
                base.delete(key);
            } else {
                base.set(key, hashEntry(data, contentId));
            }
        }
        saveBase(share.id, previous, base);
        saveShareState({ shareId: share.id, rootNoteId: share.rootNoteId, seq });
    });
    getLog().info(`Collaboration: sent ${changes.length} changes of share '${share.id}'.`);
}

function snapshotOf(share: HubShare, base: Base) {
    return takeSnapshot(share.rootNoteId, base, getNoteIdsOfOtherShares(share.id));
}

function isPlaced(rootNoteId: string) {
    const root = becca.getNote(rootNoteId);
    return !root || root.getParentBranches().length > 0;
}

function placeRoot(rootNoteId: string) {
    const branch = new BBranch({
        parentNoteId: "root", noteId: rootNoteId, prefix: null, isExpanded: false
    } as ConstructorParameters<typeof BBranch>[0]);
    branch.save();
    emitWritten("branches", branch);
}

/** The changes come from elsewhere, so the scripts and templates that react to changes stay off. */
function inTransaction<T>(callback: () => T): T {
    return cls.init(() => {
        cls.disableEntityEvents();
        return getSql().transactional(callback);
    });
}
