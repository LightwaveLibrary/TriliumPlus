import { ALLOWED_NOTE_TYPES, type AttachmentRow, COLLABORATION_LABEL, isDerivedAttachmentRole } from "@triliumnext/commons";
import { attributes, type BAttribute, becca, type BNote, getSql } from "@triliumnext/core";
import { createHash } from "crypto";

import type { Change } from "./hub_client.js";
import type { Base } from "./state.js";

export type Entry = Omit<Change, "deleted" | "data"> & {
    data: Record<string, unknown>;
    hash: string;
};

/** The shared entities of a subtree by their keys, as this instance has them. */
export interface Snapshot {
    entries: Map<string, Entry>;
    /** Notes that were shared and are protected now. They stay as they are for the others. */
    frozenNoteIds: Set<string>;
}

/** The IDs of attributes that this service adds, each for one person only, start with it. */
export const LOCAL_ATTRIBUTE_PREFIX = "collab";

const NOTE_ID = /^[A-Za-z0-9][A-Za-z0-9_]{3,63}$/;
const ENTITY_ID = /^[A-Za-z0-9_]{4,64}$/;

/** Notes that configure the app of one person, or that show content of the app itself. */
const UNSHARED_TYPES = new Set([ "launcher", "contentWidget", "doc", "plugin" ]);

/** Labels that give a note a role in the app of one person, change its look or run actions. */
const PERSONAL_LABELS = new Set([
    COLLABORATION_LABEL, "action", "appcss", "apptheme", "appthemebase", "bookmarkfolder",
    "calendarroot", "clipperinbox", "inbox", "keyboardshortcut", "llmchathome", "notificationgroup",
    "searchhome", "sqlconsolehome", "workspacecalendarroot", "workspaceinbox",
    "workspacellmchathome", "workspacesearchhome"
]);

export function isShareableNoteId(noteId: string) {
    return noteId !== "root" && NOTE_ID.test(noteId);
}

export function isShareableNoteType(type: unknown) {
    return ALLOWED_NOTE_TYPES.some((allowed) => allowed === type)
        && !UNSHARED_TYPES.has(String(type));
}

export function isEntityId(id: unknown): id is string {
    return typeof id === "string" && ENTITY_ID.test(id);
}

/**
 * Whether an attribute travels with its note. The ones that run code, raise reminders, publish the
 * note or set up the app of its owner don't, whether they are sent or received.
 */
export function isShareableAttribute(type: string, name: string, value: string) {
    // An attribute that a parent hands to new children has the effect of the bare name there.
    const effectiveName = name.trim().toLowerCase().replace(/^(child:)+/, "");
    if (/^(share|reminder)/.test(effectiveName) || PERSONAL_LABELS.has(effectiveName)) {
        return false;
    }
    if (type === "label" && effectiveName === "webviewsrc") {
        return /^https?:\/\//i.test(value);
    }
    if (type === "label" && /^due(:|$)/.test(effectiveName)) {
        return true;
    }
    return attributes.isAttributeType(type) && !attributes.isAttributeDangerous(type, name);
}

/**
 * Reads what the notes under `rootNoteId` hold, without the ones in `excludedNoteIds`, which are in
 * other shares. `base` tells the notes that were shared before.
 */
export function takeSnapshot(
    rootNoteId: string, base: Base, excludedNoteIds: ReadonlySet<string>
): Snapshot {
    const entries: Snapshot["entries"] = new Map();
    const frozenNoteIds = new Set<string>();
    const notes = new Map<string, BNote>();

    const add = (entry: Omit<Entry, "hash">) => {
        entries.set(entry.key, { ...entry, hash: hashEntry(entry.data, entry.contentId) });
    };
    const isIncluded = (note: BNote) => isShareableNoteId(note.noteId)
        && !note.isVirtual && !note.isDeleted && note.title !== undefined
        && isShareableNoteType(note.type) && !excludedNoteIds.has(note.noteId)
        && (!note.isProtected || base.has(`note:${note.noteId}`));

    const visit = (note: BNote) => {
        if (notes.has(note.noteId)) {
            return;
        }
        notes.set(note.noteId, note);
        if (note.isProtected) {
            frozenNoteIds.add(note.noteId);
        } else {
            addNote(note, add);
        }
        for (const branch of note.getChildBranches()) {
            const child = branch?.getNote();
            if (!branch || !child || !isIncluded(child)) {
                continue;
            }
            add({
                key: `branch:${note.noteId}/${child.noteId}`,
                data: {
                    prefix: branch.prefix || null,
                    notePosition: branch.notePosition
                },
                contentId: null,
                modified: branch.utcDateModified ?? ""
            });
            visit(child);
        }
    };

    const root = becca.notes[rootNoteId];
    if (root && isIncluded(root)) {
        visit(root);
    }

    for (const note of notes.values()) {
        if (!frozenNoteIds.has(note.noteId)) {
            for (const attribute of note.getOwnedAttributes()) {
                addAttribute(attribute, rootNoteId, notes, add);
            }
        }
    }
    addAttachments([ ...notes.keys() ].filter((noteId) => !frozenNoteIds.has(noteId)), add);
    return { entries, frozenNoteIds };
}

/** The hash that tells whether an entity changed. */
export function hashEntry(data: Record<string, unknown> | null, contentId: string | null) {
    return createHash("sha256").update(JSON.stringify([ data, contentId ])).digest("base64")
        .slice(0, 22);
}

type Add = (entry: Omit<Entry, "hash">) => void;

function addNote(note: BNote, add: Add) {
    const modified = note.utcDateModified ?? "";
    add({
        key: `note:${note.noteId}`,
        data: {
            title: note.title,
            type: note.type,
            mime: note.mime,
            dateCreated: note.dateCreated,
            utcDateCreated: note.utcDateCreated
        },
        contentId: null,
        modified
    });
    if (note.blobId) {
        // On its own, so that a new title by one person and a new text by another both stay.
        add({ key: `content:${note.noteId}`, data: {}, contentId: note.blobId, modified });
    }
}

function addAttribute(
    attribute: BAttribute, rootNoteId: string, notes: ReadonlyMap<string, BNote>, add: Add
) {
    const { attributeId, noteId, type, name, value, isInheritable, position } = attribute;
    const isPersonalColor = noteId === rootNoteId && type === "label" && name === "color";
    if (!isEntityId(attributeId) || attributeId.startsWith(LOCAL_ATTRIBUTE_PREFIX)
        || isPersonalColor || !isShareableAttribute(type, name, value)) {
        return;
    }
    // A relation to a private note would tell the others about it. A built-in note is everywhere.
    if (type === "relation" && !notes.has(value) && !value.startsWith("_")) {
        return;
    }
    add({
        key: `attribute:${attributeId}`,
        data: { noteId, type, name, value, isInheritable, position },
        contentId: null,
        modified: attribute.utcDateModified ?? ""
    });
}

function addAttachments(noteIds: string[], add: Add) {
    const rows = getSql().getManyRows<AttachmentRow>(/*sql*/`
        SELECT attachmentId, ownerId, role, mime, title, position, blobId, utcDateModified
        FROM attachments WHERE isDeleted = 0 AND isProtected = 0 AND ownerId IN (???)`, noteIds);
    for (const row of rows) {
        const { attachmentId, ownerId, role, mime, title, position, blobId } = row;
        if (!isEntityId(attachmentId) || !blobId || isDerivedAttachmentRole(role)) {
            continue;
        }
        add({
            key: `attachment:${attachmentId}`,
            data: { ownerId, role, mime, title, position },
            contentId: blobId,
            modified: row.utcDateModified ?? ""
        });
    }
}
