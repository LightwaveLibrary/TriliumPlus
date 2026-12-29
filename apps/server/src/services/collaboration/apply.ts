import type { AttributeType, NoteType } from "@triliumnext/commons";
import {
    BAttachment, BAttribute, BBranch, becca, BNote, events, getLog, getSql, note_service, sanitize,
    tree, utils
} from "@triliumnext/core";

import type { Change } from "./hub_client.js";
import { splitKey } from "./merge.js";
import {
    isEntityId, isShareableAttribute, isShareableNoteId, isShareableNoteType, LOCAL_ATTRIBUTE_PREFIX
} from "./snapshot.js";
import { markWrittenByOthers } from "./state.js";

export interface ApplyOptions {
    rootNoteId: string;
    /**
     * The notes that belong to the share on this instance. The changes of others reach no other
     * note, whatever ID they name.
     */
    noteIds: Set<string>;
    getContent(contentId: string): Uint8Array | null;
}

/**
 * Writes the changes of others into the notes of this instance. They come from another person, so
 * each is checked, and a bad one is left out. Has to run in a transaction with the entity events
 * off, since a change that was made elsewhere must not run the actions of a change made here.
 */
export function applyChanges(changes: Change[], options: ApplyOptions) {
    const { rootNoteId, noteIds, getContent } = options;
    const each = (
        kind: string,
        write: (id: string, data: Record<string, unknown>, content: Uint8Array | null) => void
    ) => {
        for (const change of changes) {
            const [ changeKind, id ] = splitKey(change.key);
            if (`${changeKind}${change.deleted ? "-deleted" : ""}` !== kind) {
                continue;
            }
            try {
                const { data, contentId } = change;
                write(id, data ?? {}, contentId ? getContent(contentId) : null);
            } catch (e) {
                const [ message ] = utils.safeExtractMessageAndStackFromError(e);
                getLog().error(`Collaboration: left out '${change.key}': ${message}`);
            }
        }
    };

    each("note", (noteId, data) => writeNote(noteId, data, noteIds));
    each("content", (noteId, _data, content) => {
        if (noteIds.has(noteId) && content) {
            writeContent(becca.getNoteOrThrow(noteId), content);
        }
    });
    // The new places come first, so that a moved note isn't deleted with its old place.
    each("branch", (id, data) => {
        const [ parentNoteId, noteId ] = id.split("/");
        if (noteId !== rootNoteId && noteIds.has(parentNoteId) && noteIds.has(noteId)) {
            writeBranch(parentNoteId, noteId, data);
        }
    });
    each("branch-deleted", (id) => {
        const [ parentNoteId, noteId ] = id.split("/");
        if (noteId !== rootNoteId && noteIds.has(parentNoteId) && noteIds.has(noteId)) {
            becca.getBranchFromChildAndParent(noteId, parentNoteId)?.deleteBranch();
        }
    });
    each("attribute", (id, data) => writeAttribute(id, data, noteIds));
    each("attribute-deleted", (id) => {
        const attribute = becca.attributes[id];
        if (attribute && noteIds.has(attribute.noteId)) {
            attribute.markAsDeleted();
        }
    });
    each("attachment", (id, data, content) => writeAttachment(id, data, content, noteIds));
    each("attachment-deleted", (id) => {
        const attachment = becca.getAttachment(id);
        if (attachment && noteIds.has(attachment.ownerId)) {
            attachment.markAsDeleted();
        }
    });
}

function writeNote(noteId: string, data: Record<string, unknown>, noteIds: Set<string>) {
    const { title, type, mime, dateCreated, utcDateCreated } = data;
    if (!isShareableNoteId(noteId) || typeof title !== "string" || typeof mime !== "string"
        || !isShareableNoteType(type)) {
        throw new Error("The note is not valid.");
    }

    let note = becca.getNote(noteId);
    // A note without a title only stands in for one that a branch or relation names.
    if (!note || note.title === undefined) {
        const row = {
            noteId, title, type: type as NoteType, mime, isProtected: false,
            ...(isDate(dateCreated) && isDate(utcDateCreated) && { dateCreated, utcDateCreated })
        };
        if (note) {
            note.updateFromRow(row);
        } else {
            note = new BNote(row);
        }
        note.save();
        note.setContent("");
        noteIds.add(noteId);
    } else if (!noteIds.has(noteId) || note.isProtected) {
        throw new Error("The note does not belong to the share.");
    } else {
        note.title = title;
        note.type = type as NoteType;
        note.mime = mime;
        note.save();
    }
    emitWritten("notes", note);
}

function writeContent(note: BNote, content: Uint8Array) {
    if (note.isProtected) {
        throw new Error("The note is protected.");
    }
    markWrittenByOthers(note.noteId);
    note_service.saveRevisionIfNeeded(note);
    note.setContent(sanitizeContent(note, content));
    emitWritten("notes", note);
}

/** Takes scripts out of content that the client shows as HTML. */
export function sanitizeContent(note: BNote, content: Uint8Array) {
    return note.type === "text" || note.type === "book"
        ? sanitize.sanitizeHtml(new TextDecoder().decode(content)) : content;
}

function writeBranch(parentNoteId: string, noteId: string, data: Record<string, unknown>) {
    const prefix = typeof data.prefix === "string" ? data.prefix : null;
    const notePosition = typeof data.notePosition === "number" ? data.notePosition : 0;

    let branch = becca.getBranchFromChildAndParent(noteId, parentNoteId);
    if (branch) {
        branch.prefix = prefix;
        branch.notePosition = notePosition;
    } else {
        const { success, message } = tree.validateParentChild(parentNoteId, noteId);
        if (!success) {
            throw new Error(message);
        }
        branch = new BBranch({ parentNoteId, noteId, prefix, notePosition, isExpanded: false });
    }
    branch.save();
    emitWritten("branches", branch);
}

function writeAttribute(
    attributeId: string, data: Record<string, unknown>, noteIds: ReadonlySet<string>
) {
    const { noteId, type, name, value, isInheritable, position } = data;
    if (!isEntityId(attributeId) || attributeId.startsWith(LOCAL_ATTRIBUTE_PREFIX)
        || typeof noteId !== "string" || !noteIds.has(noteId) || typeof type !== "string"
        || typeof name !== "string" || !name.trim() || typeof value !== "string") {
        throw new Error("The attribute is not valid.");
    }
    const row = {
        attributeId,
        noteId,
        type: type as AttributeType,
        name: utils.sanitizeAttributeName(name),
        value: value.includes("<") ? sanitize.sanitizeHtml(value) : value,
        isInheritable: !!isInheritable,
        position: typeof position === "number" ? position : 0
    };
    if (!isShareableAttribute(type, row.name, row.value)) {
        throw new Error("Attributes of this kind are not shared.");
    }

    const existing = becca.attributes[attributeId];
    if (existing && existing.noteId !== noteId) {
        throw new Error("The attribute belongs to another note.");
    }
    if (existing && existing.type === type && existing.name === row.name
        && (type === "label" || existing.value === row.value)) {
        existing.value = row.value;
        existing.isInheritable = row.isInheritable;
        existing.position = row.position;
        existing.save();
        emitWritten("attributes", existing);
        return;
    }
    // The indexes of Becca follow a new name or target only for a new object.
    existing?.markAsDeleted();
    const attribute = new BAttribute(row);
    try {
        attribute.save();
    } catch (e) {
        // The constructor has added it to its note already.
        events.emit(events.ENTITY_DELETE_SYNCED, { entityName: "attributes", entityId: attributeId });
        throw e;
    }
    emitWritten("attributes", attribute);
}

function writeAttachment(
    attachmentId: string, data: Record<string, unknown>, content: Uint8Array | null,
    noteIds: ReadonlySet<string>
) {
    const { ownerId, role, mime, title, position } = data;
    if (!isEntityId(attachmentId) || typeof ownerId !== "string" || !noteIds.has(ownerId)
        || typeof role !== "string" || typeof mime !== "string" || typeof title !== "string") {
        throw new Error("The attachment is not valid.");
    }
    const ownerOfId = getSql().getValue<string | null>(
        "SELECT ownerId FROM attachments WHERE attachmentId = ?", [ attachmentId ]);
    if (ownerOfId && ownerOfId !== ownerId) {
        throw new Error("The attachment belongs to another note.");
    }

    const row = {
        attachmentId, ownerId, role, mime, title,
        position: typeof position === "number" ? position : 0
    };
    const attachment = becca.getAttachment(attachmentId);
    if (attachment) {
        Object.assign(attachment, row);
        if (content) {
            attachment.setContent(content, { forceSave: true });
        } else {
            attachment.save();
        }
    } else if (content) {
        new BAttachment({ ...row, isProtected: false }).setContent(content, { forceSave: true });
    }
}

/** Has Becca refresh what it derives from the entity, as for one that came by sync. */
export function emitWritten(entityName: string, entity: BNote | BBranch | BAttribute) {
    events.emit(events.ENTITY_CHANGE_SYNCED, { entityName, entityRow: entity.getPojo() });
}

function isDate(value: unknown): value is string {
    return typeof value === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}(Z|[+-]\d{4})$/.test(value);
}
