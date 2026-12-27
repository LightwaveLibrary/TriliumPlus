/**
 * Turns strokes into paint. A drawing is a list of items, and its pixels are computed from them, so
 * a stroke can be reshaped, recolored or drawn again at print size and always looks the same.
 */
import { clamp, type Layer, type PaintItem } from "./illustration_document";
import {
    type Box, BRUSHES, getBlend, getItemBox, getOutlineCurves, getRadius, growBox, isShape,
    splitRings, walkItem, Walker
} from "./paint_geometry";
import { createCanvas, createRandom, getContext, getTextures } from "./paint_textures";

type Context = CanvasRenderingContext2D;

/** A part of a canvas in pixels. */
export interface Region {
    x: number;
    y: number;
    w: number;
    h: number;
}

/** The decoded pictures of `image` items by their `src`. A picture that cannot be read is left out. */
const pictures = new Map<string, HTMLImageElement>();

/** Loads the pictures that `layers` show, which `renderItems()` needs before it draws them. */
export async function loadPictures(layers: Layer[]) {
    const sources = new Set<string>();
    for (const { items } of layers) {
        for (const { src } of items) {
            if (src && !pictures.has(src)) sources.add(src);
        }
    }
    await Promise.all([ ...sources ].map(async (src) => {
        try {
            pictures.set(src, await decodePicture(src));
        } catch (e) {
            console.error("Could not load a picture of an illustration", e);
        }
    }));
}

export async function decodePicture(url: string) {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    return picture;
}

/**
 * Lays the stamps of one stroke. The stroke goes to `a`, and the part away from its edge to `b`
 * for brushes that pool. The same points give the same stamps at any scale.
 */
export class StrokePainter {

    /** The area painted since it was last cleared, in document units. */
    dirty: Box | undefined;
    private readonly walker: Walker;

    constructor(item: PaintItem, a: Context, b: Context, visible?: Box) {
        const { brush, size } = item;
        const random = createRandom(item.seed);
        const getItemRadius = (p: number, t: number) => getRadius(brush, size, p, t);
        const getSpacing = (p: number, t: number) => {
            const { min, share } = STAMP_SPACING[brush] ?? { min: 1, share: 0.3 };
            return Math.max(min, getItemRadius(p, t) * share);
        };
        let last: { x: number, y: number } | undefined;
        this.walker = new Walker(getSpacing, (x, y, p, t, angle) => {
            const r = getItemRadius(p, t);
            const turn = random() * 6.283;
            const from = last ?? { x, y };
            last = { x, y };
            if (visible && (x + r < visible.x0 || x - r > visible.x1
                || y + r < visible.y0 || y - r > visible.y1)) return;
            this.dirty = growBox(growBox(this.dirty, x, y, r + 2), from.x, from.y, r + 2);
            const { pencilStamp, watercolorStamp, gouacheStamps } = getTextures();
            switch (brush) {
                case "pencil":
                    a.globalAlpha = clamp((0.04 + 0.55 * p ** 1.7) / (1 + 1.2 * t), 0, 1);
                    stamp(a, pencilStamp, x, y, r * 1.15, turn);
                    break;
                case "watercolor":
                    stamp(a, watercolorStamp, x, y, r, turn);
                    stamp(b, watercolorStamp, x, y, Math.max(0.5, r - clamp(r * 0.12, 3, 11)), turn);
                    break;
                case "gouache": {
                    // Fades between two loads of the brush, so that pressure shows no steps.
                    const load = clamp((p - 0.12) * 4, 0, 2);
                    const low = Math.min(1, Math.floor(load));
                    for (const [ index, share ] of [ [ low, 1 - (load - low) ], [ low + 1, load - low ] ]) {
                        if (share < 0.02) continue;
                        a.globalAlpha = (0.16 + 0.3 * p) * share;
                        stamp(a, gouacheStamps[index], x, y, r * 1.06, angle);
                    }
                    break;
                }
                default:
                    a.lineCap = "round";
                    a.lineWidth = r * 2;
                    a.beginPath();
                    a.moveTo(from.x, from.y);
                    a.lineTo(x + 0.01, y);
                    a.stroke();
            }
        });
    }

    push(x: number, y: number, p: number, t: number) {
        this.walker.push(x, y, p, t);
    }

    end() {
        this.walker.end();
    }

}

/** The distance between two stamps, as a share of the radius and at least `min` document units. */
const STAMP_SPACING: Partial<Record<string, { min: number, share: number }>> = {
    pencil: { min: 1.2, share: 0.28 },
    watercolor: { min: 2, share: 0.16 },
    gouache: { min: 1.5, share: 0.1 }
};

function stamp(ctx: Context, image: HTMLCanvasElement, x: number, y: number, r: number, turn: number) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(turn);
    ctx.drawImage(image, -r, -r, 2 * r, 2 * r);
    ctx.restore();
}

/** The outlines of a shape as a path. */
export function getShapePath(item: PaintItem) {
    const path = new Path2D();
    for (const pts of splitRings(item)) {
        for (const [ i, [ x, y, ...curve ] ] of getOutlineCurves(pts).entries()) {
            if (i === 0) path.moveTo(x, y);
            path.bezierCurveTo(...curve);
        }
        path.closePath();
    }
    return path;
}

/** Sets `ctx` to draw document units at `scale`, with the pixel (`x`, `y`) of the page at its corner. */
export function resetContext(ctx: Context, scale = 1, x = 0, y = 0) {
    ctx.setTransform(scale, 0, 0, scale, -x, -y);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = ctx.strokeStyle = "#000";
}

/**
 * Makes paint out of the stamps in `a` and `b`: pools it at the edge, lets the paper take its
 * share and colors it. `region` is in pixels of the canvases, whose corner is the pixel
 * (`originX`, `originY`) of the page.
 */
export function finishPaint(
    out: Context, a: Context, b: Context, item: PaintItem, region: Region, scale: number,
    originX = 0, originY = 0
) {
    const { pool, grain, hasTone } = BRUSHES[item.brush];
    const { x, y, w, h } = region;
    resetContext(out);
    out.clearRect(x, y, w, h);
    out.drawImage(a.canvas, x, y, w, h, x, y, w, h);
    if (pool) {
        out.globalCompositeOperation = "destination-out";
        out.globalAlpha = pool;
        out.drawImage(b.canvas, x, y, w, h, x, y, w, h);
        out.globalAlpha = 1;
    }
    out.setTransform(scale, 0, 0, scale, -originX, -originY);
    const fill = (style: CanvasPattern | CanvasGradient | string | null) => {
        out.fillStyle = style ?? "transparent";
        out.fillRect((x + originX) / scale, (y + originY) / scale, w / scale, h / scale);
    };
    if (grain) {
        out.globalCompositeOperation = "destination-out";
        fill(out.createPattern(getTextures()[grain], "repeat"));
    }
    out.globalCompositeOperation = "source-atop";
    if (item.grad) {
        const [ x1, y1, x2, y2 ] = item.grad;
        const gradient = out.createLinearGradient(x1, y1, x2, y2);
        gradient.addColorStop(0, item.color);
        gradient.addColorStop(1, item.color2 ?? item.color);
        fill(gradient);
    } else {
        fill(item.color);
    }
    if (hasTone) fill(out.createPattern(getTextures().tone, "repeat"));
}

/** Two canvases for stamps and one for finished paint, which `renderItems()` uses for each item. */
let scratch: Context[] = [];

function getScratch(w: number, h: number) {
    while (scratch.length < 3) scratch.push(getContext(createCanvas(w, h)));
    for (const { canvas } of scratch) {
        if (canvas.width >= w && canvas.height >= h) continue;
        canvas.width = Math.max(canvas.width, w);
        canvas.height = Math.max(canvas.height, h);
    }
    return scratch;
}

/** Gives the memory of the scratch canvases back, which Safari otherwise keeps for long. */
export function freeScratch() {
    for (const { canvas } of scratch) freeCanvas(canvas);
    scratch = [];
}

export function freeCanvas(canvas: HTMLCanvasElement) {
    canvas.width = canvas.height = 0;
}

/**
 * Draws the `items` that touch `region` of the page, in pixels at `scale`, and leaves the rest of
 * the canvas alone. (`left`, `top`) is the pixel of the page at the corner of `ctx`.
 */
export function renderItems(
    ctx: Context, items: PaintItem[], scale: number, region: Region, left = 0, top = 0
) {
    resetContext(ctx);
    ctx.save();
    ctx.beginPath();
    ctx.rect(region.x - left, region.y - top, region.w, region.h);
    ctx.clip();
    ctx.clearRect(region.x - left, region.y - top, region.w, region.h);
    for (const item of items) {
        const box = getItemBox(item);
        const x = Math.max(region.x, Math.floor(box.x0 * scale) - 1);
        const y = Math.max(region.y, Math.floor(box.y0 * scale) - 1);
        const w = Math.min(region.x + region.w, Math.ceil(box.x1 * scale) + 1) - x;
        const h = Math.min(region.y + region.h, Math.ceil(box.y1 * scale) + 1) - y;
        if (w <= 0 || h <= 0) continue;
        const visible = {
            x0: x / scale, y0: y / scale, x1: (x + w) / scale, y1: (y + h) / scale
        };

        if (item.brush === "eraser" || item.brush === "cut" || item.brush === "image") {
            resetContext(ctx, scale, left, top);
            drawDirectly(ctx, item, visible);
            continue;
        }

        const [ a, b, out ] = getScratch(w, h);
        for (const canvas of [ a, b ]) {
            resetContext(canvas);
            canvas.clearRect(0, 0, w, h);
            resetContext(canvas, scale, x, y);
        }
        if (isShape(item)) fillShape(item, a, b);
        else walkItem(item, new StrokePainter(item, a, b, visible));
        finishPaint(out, a, b, item, { x: 0, y: 0, w, h }, scale, x, y);
        resetContext(ctx);
        ctx.globalAlpha = item.opacity * BRUSHES[item.brush].opacity;
        ctx.globalCompositeOperation = getBlend(item);
        ctx.drawImage(out.canvas, 0, 0, w, h, x - left, y - top, w, h);
    }
    ctx.restore();
    resetContext(ctx);
}

/** Draws an item that has no texture: a picture, or what takes paint away. */
function drawDirectly(ctx: Context, item: PaintItem, visible: Box) {
    if (item.brush === "image") {
        const picture = item.src && pictures.get(item.src);
        if (!picture) return;
        const [ left, top ] = item.pts;
        ctx.globalAlpha = item.opacity;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(picture, left, top, item.pts[8] - left, item.pts[9] - top);
        return;
    }
    ctx.globalCompositeOperation = "destination-out";
    if (item.brush === "cut") ctx.fill(getShapePath(item));
    else walkItem(item, new StrokePainter(item, ctx, ctx, visible));
}

/** The width of the edge where a wash pools, in document units. */
const WASH_EDGE = 18;

function fillShape(item: PaintItem, a: Context, b: Context) {
    const path = getShapePath(item);
    a.fill(path, item.evenodd ? "evenodd" : "nonzero");
    if (!BRUSHES[item.brush].pool) return;
    b.fill(path, item.evenodd ? "evenodd" : "nonzero");
    b.globalCompositeOperation = "destination-out";
    b.lineWidth = WASH_EDGE;
    b.lineJoin = "round";
    b.stroke(path);
}
