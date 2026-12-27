import { ILLUSTRATION_MIME } from "@triliumnext/commons";
import { beforeAll, describe, expect, it, vi } from "vitest";

import becca from "../becca/becca.js";
import { getContext } from "./context.js";
import noteService from "./notes.js";
import sqlInit from "./sql_init.js";

const PNG = { role: "image", mime: "image/png", title: "a.png", content: new Uint8Array([ 1, 2, 3 ]) };

describe("illustration notes", () => {
    beforeAll(async () => {
        sqlInit.initializeDb();
        await sqlInit.dbReady;
    });

    it("keep the pictures of their layers and the preview, and let go of the others", () => {
        const note = createIllustration();
        const [ used, removed, preview ] = getContext().init(() => [
            note.saveAttachment(PNG),
            note.saveAttachment({ ...PNG, title: "removed.png" }),
            note.saveAttachment({ ...PNG, mime: "image/svg+xml", title: "illustration-export.svg" })
        ]);

        getContext().init(() => noteService.updateNoteData(note.noteId, drawing(used.attachmentId)));
        expect([ used, removed, preview ].map(isScheduledForErasure)).toStrictEqual([ false, true, false ]);

        // Undo in the note brings the picture back.
        getContext().init(() => noteService.updateNoteData(note.noteId,
            drawing(used.attachmentId, removed.attachmentId)));
        expect(isScheduledForErasure(removed)).toBe(false);
    });

    it("get pictures of their own when they are duplicated", async () => {
        const note = createIllustration();
        const picture = getContext().init(() => note.saveAttachment(PNG));
        getContext().init(() => noteService.updateNoteData(note.noteId, drawing(picture.attachmentId)));

        const copy = getContext().init(() => noteService.duplicateSubtree(note.noteId, "root")).note;
        await vi.waitFor(() => expect(copy.getAttachmentsByRole("image")).toHaveLength(1));
        const [ copied ] = copy.getAttachmentsByRole("image");
        expect(copied.attachmentId).not.toBe(picture.attachmentId);
        expect(copy.getContent()).toBe(drawing(copied.attachmentId));
    });

    it("do not pass their media type on to the code notes created below them", () => {
        const child = getContext().init(() => noteService.createNewNoteWithTarget("into", undefined, {
            parentNoteId: createIllustration().noteId, title: "Child", content: ""
        } as Parameters<typeof noteService.createNewNoteWithTarget>[2])).note;
        expect(child.type).toBe("text");
    });
});

function createIllustration() {
    return getContext().init(() => noteService.createNewNote({
        parentNoteId: "root", title: "Fox", type: "code", mime: ILLUSTRATION_MIME, content: drawing()
    })).note;
}

function drawing(...attachmentIds: (string | undefined)[]) {
    const items = attachmentIds.map((id) => ({ brush: "image", src: `api/attachments/${id}/image/a.png` }));
    return JSON.stringify({ version: 1, format: "square", layers: [ { name: "Sketch", items } ] });
}

function isScheduledForErasure({ attachmentId }: { attachmentId?: string }) {
    return !!becca.getAttachment(attachmentId ?? "")?.utcDateScheduledForErasureSince;
}
