import { becca, cls, notifications, options } from "@triliumnext/core";
import { t } from "i18next";

import type { NoteChange } from "./hub_client.js";

const PRODUCER = { kind: "built-in", name: "trilium:collaboration" } as const;
const MAX_LISTED = 10;
const MAX_TITLE_LENGTH = 100;

/** Shows one notification about everything in `changes`, unless the user turned these off. */
export function notifyOfChanges(changes: NoteChange[]) {
    if (!changes.length || !options.getOptionBool("collaborationNotificationsEnabled")) {
        return;
    }
    cls.init(() => notifications.getNotificationService().create({
        ...changes.length === 1 ? describeOne(changes[0]) : describeMany(changes),
        icon: "bx bx-group",
        category: "general",
        attentionLevel: "medium"
    }, PRODUCER));
}

function describeOne(change: NoteChange) {
    const isRoot = change.noteId === change.rootNoteId;
    return {
        title: clean(change.title),
        description: isRoot ? describe(change) : t("collaboration.change-in-folder", {
            change: describe(change), folder: clean(change.rootTitle), interpolation: { escapeValue: false }
        }),
        ...linkTo(change.kind === "deleted" ? change.rootNoteId : change.noteId)
    };
}

function describeMany(changes: NoteChange[]) {
    const lines = changes.slice(0, MAX_LISTED).map((change) => t("collaboration.change-of-note", {
        title: clean(change.title), change: describe(change), interpolation: { escapeValue: false }
    }));
    if (changes.length > MAX_LISTED) {
        lines.push(t("collaboration.more-changes", { count: changes.length - MAX_LISTED }));
    }
    const rootNoteIds = new Set(changes.map(({ rootNoteId }) => rootNoteId));
    return {
        title: t("collaboration.notes-changed", { count: changes.length }),
        description: lines.join("\n"),
        ...rootNoteIds.size === 1 && linkTo(changes[0].rootNoteId)
    };
}

function describe({ kind, authors }: NoteChange) {
    return authors.length
        ? t(`collaboration.${kind}-by`, {
            people: authors.map(clean).join(", "), interpolation: { escapeValue: false }
        })
        : t(`collaboration.${kind}`);
}

/** A note that is missing here would make the notification count as one about a protected note. */
function linkTo(noteId: string) {
    return becca.getNote(noteId) ? { noteId } : {};
}

/** A notification refuses control characters. */
function clean(text: string) {
    return text.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, MAX_TITLE_LENGTH);
}
