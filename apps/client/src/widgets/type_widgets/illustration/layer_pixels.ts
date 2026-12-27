import { clamp, type Drawing, getPageSize, type Layer } from "./illustration_document";
import { freeCanvas, freeScratch, renderItems } from "./paint_engine";
import { type Box, getItemBox, growBox } from "./paint_geometry";
import { createCanvas, getContext } from "./paint_textures";

/** The most pixels a layer keeps for the screen. An iPad runs out of canvas memory with more. */
const MAX_LAYER_PIXELS = 3.6e6;

interface LayerCanvas {
    ctx: CanvasRenderingContext2D;
    /** The items that the pixels show. */
    items: Layer["items"];
}

/** The pixels of each layer on screen, which follow the drawing by painting only what changed. */
export default class LayerPixels {

    /** The pixels per document unit. */
    readonly scale: number;
    readonly width: number;
    readonly height: number;
    private readonly canvases = new Map<string, LayerCanvas>();

    constructor(format: Drawing["format"]) {
        const { w, h } = getPageSize(format);
        this.scale = Math.min(1, Math.sqrt(MAX_LAYER_PIXELS / (w * h)));
        this.width = Math.ceil(w * this.scale);
        this.height = Math.ceil(h * this.scale);
    }

    /** The canvas of a layer, which is drawn on directly for a live stroke. */
    getContext(layerId: string) {
        const canvas = this.canvases.get(layerId);
        if (!canvas) throw new Error(`The layer '${layerId}' has no pixels.`);
        return canvas.ctx;
    }

    /** Says that the pixels of a layer already show `items`, after a stroke was drawn on them. */
    markDrawn(layerId: string, items: Layer["items"]) {
        const canvas = this.canvases.get(layerId);
        if (canvas) canvas.items = items;
    }

    /** Paints what differs between the pixels and `layers`. */
    sync(layers: Layer[]) {
        for (const [ id, { ctx } ] of this.canvases) {
            if (layers.some((layer) => layer.id === id)) continue;
            freeCanvas(ctx.canvas);
            this.canvases.delete(id);
        }
        for (const { id, items } of layers) {
            let canvas = this.canvases.get(id);
            if (!canvas) {
                canvas = { ctx: getContext(createCanvas(this.width, this.height)), items: [] };
                this.canvases.set(id, canvas);
            }
            if (canvas.items === items) continue;
            const changed = getChangedBox(canvas.items, items);
            canvas.items = items;
            if (changed) this.paint(canvas, changed);
        }
    }

    /** Paints a layer again, such as after an eraser stroke that was dropped. */
    repaint(layerId: string) {
        const canvas = this.canvases.get(layerId);
        if (!canvas) return;
        const { width, height, scale } = this;
        this.paint(canvas, { x0: 0, y0: 0, x1: width / scale, y1: height / scale });
    }

    destroy() {
        for (const { ctx } of this.canvases.values()) freeCanvas(ctx.canvas);
        this.canvases.clear();
        freeScratch();
    }

    /** The pixels that `box` covers, cut at the edges of the page. */
    getRegion(box: Box) {
        const { scale, width, height } = this;
        const x = clamp(Math.floor(box.x0 * scale) - 2, 0, width);
        const y = clamp(Math.floor(box.y0 * scale) - 2, 0, height);
        const w = clamp(Math.ceil(box.x1 * scale) + 2, 0, width) - x;
        const h = clamp(Math.ceil(box.y1 * scale) + 2, 0, height) - y;
        return w > 0 && h > 0 ? { x, y, w, h } : undefined;
    }

    private paint({ ctx, items }: LayerCanvas, box: Box) {
        const region = this.getRegion(box);
        if (region) renderItems(ctx, items, this.scale, region);
    }

}

/** The area of the items that are only in one of the two lists. */
function getChangedBox(before: Layer["items"], after: Layer["items"]) {
    const [ old, current ] = [ new Set(before), new Set(after) ];
    let box: Box | undefined;
    for (const item of [ ...before.filter((i) => !current.has(i)), ...after.filter((i) => !old.has(i)) ]) {
        const { x0, y0, x1, y1 } = getItemBox(item);
        box = growBox(growBox(box, x0, y0), x1, y1);
    }
    return box;
}
