import {
    ILLUSTRATION_FORMAT_VERSION
} from "@triliumnext/commons/src/lib/illustration.js";

import { randomString } from "../../../services/utils";

/** Document units are pixels at this resolution. */
export const DPI = 300;
/** The paper around the trimmed page that a printer cuts off, 1/8 inch on each side. */
export const BLEED = 0.125 * DPI;

/** The trimmed size of each page format, in inches. A spread is two pages side by side. */
export const PAGE_FORMATS = {
    square: { width: 8.5, height: 8.5, isSpread: false },
    squareSpread: { width: 17, height: 8.5, isSpread: true },
    tall: { width: 8, height: 10, isSpread: false },
    tallSpread: { width: 16, height: 10, isSpread: true }
} as const;
export type PageFormat = keyof typeof PAGE_FORMATS;
export const PAGE_FORMAT_NAMES = Object.keys(PAGE_FORMATS) as PageFormat[];

/** The brushes a person draws with. */
export const DRAWING_BRUSHES = [ "pencil", "watercolor", "gouache", "ink", "eraser" ] as const;
export type DrawingBrush = typeof DRAWING_BRUSHES[number];
/** What paints an item: a brush, or for an outline a flat fill, a wash, a hole or a picture. */
export type PaintKind = DrawingBrush | "flat" | "wash" | "cut" | "image";
const PAINT_KINDS: readonly string[] = [ ...DRAWING_BRUSHES, "flat", "wash", "cut", "image" ];

export type BlendMode = "source-over" | "multiply";

/** A stroke, a shape or a picture. Items never change: an edit replaces them. */
export interface PaintItem {
    brush: PaintKind;
    /**
     * Flat `x, y, pressure, tilt` quadruples, the last two from 0 to 1. In an outline, a fourth
     * value of 1 marks a sharp corner. The outline of a picture is its four corners.
     */
    pts: number[];
    color: string;
    size: number;
    opacity: number;
    /** Picks the random turns of the stamps, so that a stroke looks the same each time. */
    seed: number;
    /** The ends of a linear gradient from `color` to `color2`, as `x1, y1, x2, y2`. */
    grad?: number[];
    color2?: string;
    /** The indexes of the points that each outline of a shape starts at, for more than one. */
    rings?: number[];
    multiply?: boolean;
    evenodd?: boolean;
    /** The picture of an `image` item: the URL of an attachment or a data URL. */
    src?: string;
}

export interface Layer {
    /** Tells layers apart while the note is open. It is not kept when the note is read again. */
    id: string;
    name: string;
    visible: boolean;
    opacity: number;
    blend: BlendMode;
    /** In drawing order, the first one at the bottom. */
    items: PaintItem[];
}

export interface Drawing {
    format: PageFormat;
    /** The first layer is at the bottom. */
    layers: Layer[];
}

/** The size of the page in document units, bleed included. */
export function getPageSize(format: PageFormat) {
    const { width, height } = PAGE_FORMATS[format];
    return { w: Math.round(width * DPI + 2 * BLEED), h: Math.round(height * DPI + 2 * BLEED) };
}

export function createLayer(name: string, items: PaintItem[] = []): Layer {
    return { id: randomString(10), name, visible: true, opacity: 1, blend: "source-over", items };
}

/** Thrown for content that holds no drawing. */
export class NotADrawingError extends Error {}

/**
 * Rebuilds a drawing from the content of a note or of a drawing file, keeping only the values that
 * are valid. A `version` above `ILLUSTRATION_FORMAT_VERSION` means that a later build saved it.
 */
export function readDrawing(content: string): { drawing: Drawing, version: number } {
    let data: Json;
    try {
        data = asRecord(JSON.parse(content));
    } catch {
        throw new NotADrawingError();
    }
    const format = PAGE_FORMAT_NAMES.find((name) => name === data.format);
    if (!format || !Array.isArray(data.layers)) throw new NotADrawingError();
    const layers = data.layers.slice(0, MAX_LAYERS).map((layer) => readLayer(asRecord(layer)));
    return {
        drawing: { format, layers },
        version: typeof data.version === "number" ? data.version : 1
    };
}

export function writeDrawing({ format, layers }: Drawing) {
    return JSON.stringify({
        app: "triliumplus-illustration", version: ILLUSTRATION_FORMAT_VERSION, format, layers
    });
}

/** The most layers a drawing has, as each takes the memory of a page. */
export const MAX_LAYERS = 40;
export const MAX_NAME_LENGTH = 60;

/** The pictures an item can show, none of which loads anything from another site. */
export const PICTURE_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i;
const PICTURE_ATTACHMENT_URL = /^api\/attachments\/[a-zA-Z0-9_]+\/image\/[^\s"'<>\\]*$/;

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json {
    return typeof value === "object" && value !== null ? value as Json : {};
}

function readLayer(layer: Json): Layer {
    const items = Array.isArray(layer.items) ? layer.items : [];
    return {
        ...createLayer(typeof layer.name === "string" ? layer.name.slice(0, MAX_NAME_LENGTH) : ""),
        visible: layer.visible !== false,
        opacity: readNumber(layer.opacity, 0, 1, 1),
        blend: layer.blend === "multiply" ? "multiply" : "source-over",
        items: items.map((item) => readItem(asRecord(item))).filter((item) => item !== undefined)
    };
}

function readItem(item: Json): PaintItem | undefined {
    const { brush, pts, grad, rings, src } = item;
    if (typeof brush !== "string" || !PAINT_KINDS.includes(brush)) return undefined;
    if (!isNumberList(pts) || pts.length < 4 || pts.length % 4 !== 0) return undefined;
    const result: PaintItem = {
        brush: brush as PaintKind,
        pts,
        color: readColor(item.color),
        size: readNumber(item.size, 1, 2000, 20),
        opacity: readNumber(item.opacity, 0, 1, 1),
        seed: Math.trunc(readNumber(item.seed, 0, 2 ** 31 - 1, 1))
    };
    if (isNumberList(grad) && grad.length === 4) {
        result.grad = grad;
        result.color2 = readColor(item.color2);
    }
    const count = pts.length / 4;
    if (isNumberList(rings) && rings[0] === 0 && rings.every((start, index) =>
        Number.isInteger(start) && start < count && (index === 0 || start > rings[index - 1]))) {
        result.rings = rings;
    }
    if (item.multiply === true) result.multiply = true;
    if (item.evenodd === true) result.evenodd = true;
    if (brush === "image") {
        const isPicture = typeof src === "string"
            && (PICTURE_DATA_URL.test(src) || PICTURE_ATTACHMENT_URL.test(src));
        if (pts.length !== 16 || !isPicture) return undefined;
        result.src = src;
    }
    return result;
}

function isNumberList(value: unknown): value is number[] {
    return Array.isArray(value) && value.every(Number.isFinite);
}

function readNumber(value: unknown, min: number, max: number, fallback: number) {
    return typeof value === "number" && Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

export function readColor(value: unknown, fallback = "#000000") {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

export function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}

/** Rounds to a tenth of a document unit, which no print shows. */
export function roundUnits(value: number) {
    return Math.round(value * 10) / 10;
}
