import { ILLUSTRATION_FILE_EXTENSION } from "@triliumnext/commons/src/lib/illustration.js";
import { NOTE_TYPE_IMAGE_ATTACHMENTS } from "@triliumnext/commons/src/lib/notes.js";

import type FNote from "../../../entities/fnote";
import type { PictureFormat } from "../../../menus/export_menu_items";
import { t } from "../../../services/i18n";
import server from "../../../services/server";
import toast from "../../../services/toast";
import utils from "../../../services/utils";
import { type Drawing, type Layer, type PaintItem, readDrawing, writeDrawing } from "./illustration_document";
import { exportPng, exportSvg } from "./illustration_export";
import { readAsDataUrl } from "./illustration_import";
import { loadPictures } from "./paint_engine";

/** The files that a drawing is exported as. */
export type ExportKind = "png" | "trimmed" | "svg" | "drawing";

/** Draws the file of `kind`, named after `title`. */
export async function createExport(
    drawing: Drawing, title: string, kind: ExportKind, onProgress?: (share: number) => void
) {
    if (kind === "png" || kind === "trimmed") {
        await loadPictures(drawing.layers);
        const blob = await exportPng(drawing, { isTrimmed: kind === "trimmed", onProgress });
        return new File([ blob ], `${title}.png`, { type: "image/png" });
    }
    const embedded = await embedPictures(drawing);
    return kind === "svg"
        ? new File([ exportSvg(embedded) ], `${title}.svg`, { type: "image/svg+xml" })
        : new File([ writeDrawing(embedded) ], `${title}.${ILLUSTRATION_FILE_EXTENSION}`,
            { type: "application/json" });
}

/** Downloads the saved drawing of `note` as a picture. */
export async function downloadIllustration(note: FNote, format: PictureFormat) {
    try {
        const { drawing } = readDrawing(await note.getContent() ?? "");
        const file = await createExport(drawing, note.title, format);
        // The page needs no click to download a data URL, and the one that started this is long over.
        utils.triggerDownload(file.name, await readAsDataUrl(file));
    } catch (e) {
        console.warn(e);
        toast.showError(t(format === "svg" ? "svg.export_to_svg" : "svg.export_to_png"));
    }
}

/** Replaces the pictures that are attachments by data URLs, for a file that stands on its own. */
export async function embedPictures(drawing: Drawing): Promise<Drawing> {
    const embed = async (src: string) => {
        if (src.startsWith("data:")) return src;
        const response = await fetch(src);
        if (!response.ok) throw new Error(`Could not read the picture '${src}'.`);
        return readAsDataUrl(await response.blob());
    };
    return { ...drawing, layers: await replacePictures(drawing.layers, embed) };
}

/**
 * Stores the pictures that are data URLs as attachments of the note, so that a save of the drawing
 * does not send them again.
 */
export function attachPictures(noteId: string, layers: Layer[]) {
    return replacePictures(layers, async (src) => {
        if (!src.startsWith("data:")) return src;
        const blob = await (await fetch(src)).blob();
        const name = `picture.${blob.type.slice("image/".length)}`;
        // `link=true` keeps the picture as it is. An image upload is otherwise made smaller.
        const { url } = await server.upload(
            `notes/${noteId}/attachments/upload?link=true`,
            new File([ blob ], name, { type: blob.type }), undefined, "POST"
        ) as { url?: string };
        const attachmentId = url?.match(/attachmentId=([a-zA-Z0-9_]+)/)?.[1];
        if (!attachmentId) throw new Error("The server did not store the picture.");
        return `api/attachments/${attachmentId}/image/${name}`;
    });
}

/** Replaces the source of each picture, asking `replace` once for each different one. */
async function replacePictures(layers: Layer[], replace: (src: string) => Promise<string>) {
    const sources = new Set(layers.flatMap(({ items }) => items.map(({ src }) => src ?? "")));
    sources.delete("");
    const replaced = new Map<string, string>();
    for (const src of sources) replaced.set(src, await replace(src));
    const replaceItem = (item: PaintItem) =>
        (item.src ? { ...item, src: replaced.get(item.src) ?? item.src } : item);
    return layers.map((layer) => ({ ...layer, items: layer.items.map(replaceItem) }));
}

/** The attachment that holds the preview picture of the note. */
export function getPreviewRow(svg: string) {
    return {
        role: "image", mime: "image/svg+xml", title: NOTE_TYPE_IMAGE_ATTACHMENTS.illustration,
        content: svg, position: 0
    };
}
