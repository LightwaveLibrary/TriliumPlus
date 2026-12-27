import {
    BLEED, createLayer, DPI, type Drawing, getPageSize, type Layer, MAX_NAME_LENGTH, NotADrawingError,
    PAGE_FORMAT_NAMES, PAGE_FORMATS, type PageFormat, PICTURE_DATA_URL, readDrawing, roundUnits
} from "./illustration_document";
import { decodePicture, freeCanvas } from "./paint_engine";
import { createCanvas, getContext } from "./paint_textures";
import { getPictureCorners } from "./reshape";

/** Why a file cannot be imported. The names are keys of `illustration.import_error_*`. */
export type ImportProblem = "unknown" | "invalid_svg" | "no_size" | "empty";

export class ImportError extends Error {

    constructor(readonly problem: ImportProblem) {
        super(problem);
    }

}

/** What a file holds: a drawing, layers of shapes, or a single picture. */
export interface ImportedFile {
    kind: "drawing" | "shapes" | "picture";
    layerCount: number;
    /** The page format that the file was made for, if it fits one. */
    format?: PageFormat;
    /** Places the content on a page of `format`. The pictures in it are data URLs. */
    getLayers(format: PageFormat): Promise<Layer[]>;
}

/** The types of file that `readImport()` reads, for the file chooser. */
export const IMPORT_ACCEPT = ".triliumart,.json,.svg,.png,.jpg,.jpeg,application/json,image/svg+xml,"
    + "image/png,image/jpeg";

/**
 * Reads a drawing file, an SVG, a PNG or a JPEG. A picture becomes one item, and an SVG becomes
 * shapes and lines, or a picture when it uses something that shapes cannot show.
 */
export async function readImport(file: File): Promise<ImportedFile> {
    const name = file.name.replace(/\.[^.]+$/, "").slice(0, MAX_NAME_LENGTH);
    const start = await file.slice(0, 2000).text();
    if (/\.(json|triliumart)$/i.test(file.name) || start.trimStart().startsWith("{")) {
        return readDrawingFile(await file.text());
    }
    if (/\.svg$/i.test(file.name) || file.type === "image/svg+xml" || /<svg[\s>]/i.test(start)) {
        const { readSvg } = await import("./svg_import");
        return readSvg(await file.text(), name);
    }

    const url = URL.createObjectURL(file);
    try {
        const picture = await decodePicture(url);
        const canKeep = /^image\/(png|jpeg|webp)$/.test(file.type);
        return createPictureImport(picture, name, { original: canKeep ? file : undefined });
    } catch {
        throw new ImportError("unknown");
    } finally {
        URL.revokeObjectURL(url);
    }
}

function readDrawingFile(content: string): ImportedFile {
    let drawing: Drawing;
    try {
        ({ drawing } = readDrawing(content));
    } catch (e) {
        throw e instanceof NotADrawingError ? new ImportError("unknown") : e;
    }
    const { format, layers } = drawing;
    if (!layers.length) throw new ImportError("empty");
    return { kind: "drawing", layerCount: layers.length, format, getLayers: async () => layers };
}

/** A page format that a size in pixels fits, and whether the size includes the bleed. */
export interface FormatMatch {
    format: PageFormat;
    hasBleed: boolean;
}

/** The first page format that one of `sizes`, each a width and a height in pixels, was made for. */
export function findFormat(sizes: [ width: number, height: number ][]): FormatMatch | undefined {
    const isNear = (a: number, b: number) => Math.abs(a - b) <= b * 0.003;
    for (const [ width, height ] of sizes) {
        for (const format of PAGE_FORMAT_NAMES) {
            const full = getPageSize(format);
            const trimmed = PAGE_FORMATS[format];
            if (isNear(width, full.w) && isNear(height, full.h)) return { format, hasBleed: true };
            if (isNear(width, trimmed.width * DPI) && isNear(height, trimmed.height * DPI)) {
                return { format, hasBleed: false };
            }
        }
    }
    return undefined;
}

/** Where a file goes on a page: at its real size if made for it, else as large as the trim fits. */
export function placeOnPage(
    width: number, height: number, match: FormatMatch | undefined, format: PageFormat
) {
    const page = getPageSize(format);
    if (match?.format === format && match.hasBleed) return { x: 0, y: 0, ...page };
    const scale = Math.min((page.w - 2 * BLEED) / width, (page.h - 2 * BLEED) / height);
    const w = width * scale;
    const h = height * scale;
    return { x: (page.w - w) / 2, y: (page.h - h) / 2, w, h };
}

/** The layer of one picture. `original` is its file, for a type that a drawing can keep as it is. */
export function createPictureImport(
    picture: HTMLImageElement, name: string,
    { original, size = [ picture.naturalWidth, picture.naturalHeight ], match = findFormat([ size ]) }:
        { original?: File, size?: [ number, number ], match?: FormatMatch }
): ImportedFile {
    return {
        kind: "picture",
        layerCount: 1,
        format: match?.format,
        async getLayers(format) {
            const { x, y, w, h } = placeOnPage(...size, match, format);
            const isLarger = picture.naturalWidth > w * 1.1 || picture.naturalHeight > h * 1.1;
            const src = original && !isLarger ? await readAsDataUrl(original) : redraw(picture, w, h);
            const pts = getPictureCorners(x, y, w, h).map(roundUnits);
            return [ createLayer(name, [
                { brush: "image", src, pts, color: "#000000", size: 20, opacity: 1, seed: 1 }
            ]) ];
        }
    };
}

export function readAsDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

/** Draws a picture at the size it has on the page. */
function redraw(picture: HTMLImageElement, w: number, h: number) {
    const canvas = createCanvas(Math.round(w), Math.round(h));
    const ctx = getContext(canvas);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/png");
    freeCanvas(canvas);
    // A canvas that is too large for the device gives an empty URL.
    if (!PICTURE_DATA_URL.test(url)) throw new Error("The picture is too large for this device.");
    return url;
}
