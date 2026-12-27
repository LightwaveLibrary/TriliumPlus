import {
    BLEED, clamp, DPI, type Drawing, DRAWING_BRUSHES, type DrawingBrush, getPageSize, type Layer,
    PAGE_FORMATS, type PageFormat, type PaintItem, roundUnits
} from "./illustration_document";
import { wrapPreview } from "./illustration_export";
import type { IllustrationSettings, ShapeFill } from "./illustration_settings";
import {
    HANDLE_REACH, LINE_REACH, MIN_POINT_DISTANCE, PALM_GUARD_TIMES, PRESSURE_CURVES, RESHAPE_SLOP,
    TILT_FULL, TILT_START
} from "./input_tuning";
import LayerPixels from "./layer_pixels";
import { finishPaint, getShapePath, resetContext, StrokePainter } from "./paint_engine";
import { BRUSHES, getBlend, getItemBox, getRadius, isShape, smoothstep } from "./paint_geometry";
import { createCanvas, getContext } from "./paint_textures";
import PointerInput, { type SurfacePoint } from "./pointer_input";
import { dragAnchor, findAnchors, moveItem } from "./reshape";

/** What the pencil does: a brush, or one of the other tools. */
export type Tool = DrawingBrush | "shape" | "reshape" | "pick";

/** What the surface shows, for the controls around it. */
export interface SurfaceState {
    drawing: Drawing;
    activeLayerId: string;
    tool: Tool;
    /** The item picked with the reshape tool. */
    selectedItem?: PaintItem;
    canUndo: boolean;
    canRedo: boolean;
    zoom: number;
    /** What the last stroke received from the device, for the pencil check. */
    lastStroke?: StrokeReport;
}

export interface StrokeReport {
    pointerType: string;
    pointCount: number;
    /** The lowest and the highest pressure, and the highest shading tilt, from 0 to 1. */
    minPressure: number;
    maxPressure: number;
    maxTilt: number;
}

interface SurfaceCallbacks {
    /** The drawing changed and has to be saved. */
    onChange(): void;
    onStateChange(state: SurfaceState): void;
    onSettingsChange(changes: Partial<IllustrationSettings>): void;
    /** A stroke was started on a layer that is hidden. */
    onHiddenLayer(name: string): void;
}

/** What a press does until it ends. */
type Gesture =
    | { mode: "stroke", item: PaintItem, painter: StrokePainter, last?: LastPoint }
    | { mode: "outline", pts: number[], last?: LastPoint }
    | { mode: "pick" }
    | { mode: "none" }
    | ReshapeGesture;

interface LastPoint {
    x: number;
    y: number;
    pressure: number;
    at: number;
}

interface ReshapeGesture {
    mode: "anchor" | "gradient" | "move";
    /** The anchor or the end of the gradient that is dragged. */
    index: number;
    item: PaintItem;
    x: number;
    y: number;
    /** The drawing before the first change. */
    before?: Drawing;
    next?: PaintItem;
    isPending?: boolean;
    /** Whether painting takes too long to follow the drag, which then shows at its end. */
    isSlow?: boolean;
}

const MIN_ZOOM = 0.04;
const MAX_ZOOM = 6;
/** The room around the page when it is fitted, in CSS pixels. */
const FIT_MARGIN = 12;
const UNDO_LIMIT = 200;
/** Changes of the same kind closer together than this are one step to undo, in milliseconds. */
const UNDO_MERGE_TIME = 900;
/** The longest time that painting can take to follow a drag, in milliseconds. */
const SLOW_PAINT_TIME = 60;
/** The longer side of the preview picture that the note keeps, in pixels. */
const PREVIEW_SIDE = 1000;
/** How long the size of the brush shows after it changed, in milliseconds. */
const BRUSH_PREVIEW_TIME = 800;
const ACCENT = "#1473e6";
const TRIM_COLOR = "#d6336c";

/** The page being drawn on: its tools, layers, selection, view and undo steps. */
export default class IllustrationSurface {

    private readonly ctx: CanvasRenderingContext2D;
    private readonly input: PointerInput;
    private readonly resizeObserver: ResizeObserver;
    private pixels: LayerPixels;
    /** The stamps, the inner stamps of brushes that pool, and the finished paint of a live stroke. */
    private liveCanvases: CanvasRenderingContext2D[] = [];

    private drawing: Drawing;
    private activeLayerId = "";
    private tool: Tool = "pencil";
    private toolBeforePick: Tool = "pencil";
    private isReadOnly = false;
    private selection: { layerId: string, index: number, anchors: number[] } | undefined;
    private gesture: Gesture | undefined;
    private lastStroke: StrokeReport | undefined;

    private undoStack: Drawing[] = [];
    private redoStack: Drawing[] = [];
    private lastEdit = { key: "", at: 0 };

    private view = { x: 0, y: 0, zoom: 1 };
    /** Whether the page still fits as `fitPage()` left it, and follows the size of the note. */
    private isFitted = true;
    private cursor: { x: number, y: number } | undefined;
    private frame: number | undefined;
    private previewTimer: ReturnType<typeof setTimeout> | undefined;
    private isDestroyed = false;

    constructor(
        private readonly canvas: HTMLCanvasElement,
        drawing: Drawing,
        private settings: IllustrationSettings,
        private readonly callbacks: SurfaceCallbacks
    ) {
        this.ctx = getContext(canvas);
        this.drawing = drawing;
        this.pixels = new LayerPixels(drawing.format);
        this.input = new PointerInput(canvas, {
            canDraw: () => !this.isReadOnly,
            canFingerDraw: () => this.settings.fingerDrawing,
            canTapUndo: () => this.settings.twoFingerUndo,
            getPalmGuardTime: () => PALM_GUARD_TIMES[this.settings.palmGuard],
            getView: () => ({ ...this.view }),
            setView: (view) => this.setView(view),
            zoomAt: (x, y, factor) => this.zoomAt(x, y, factor),
            onStart: (points) => this.startGesture(points),
            onMove: (points) => this.continueGesture(points),
            onEnd: () => this.endGesture(),
            onCancel: () => this.cancelGesture(),
            onHover: (position) => this.showCursor(position),
            onUndo: () => this.undo()
        });
        this.resizeObserver = new ResizeObserver(() => {
            if (this.isFitted) this.fitPage();
            else this.requestDraw();
        });
        this.resizeObserver.observe(canvas);
        this.load(drawing);
    }

    destroy() {
        this.isDestroyed = true;
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        clearTimeout(this.previewTimer);
        this.resizeObserver.disconnect();
        this.input.destroy();
        this.pixels.destroy();
        for (const { canvas } of this.liveCanvases) canvas.width = canvas.height = 0;
    }

    //#region Document

    /** Shows `drawing` and forgets the undo steps. The pictures in it must be loaded. */
    load(drawing: Drawing) {
        this.gesture = undefined;
        this.selection = undefined;
        this.undoStack = [];
        this.redoStack = [];
        this.lastEdit = { key: "", at: 0 };
        this.drawing = drawing;
        this.activeLayerId = drawing.layers[drawing.layers.length - 1].id;
        this.resetPixels();
        this.pixels.sync(drawing.layers);
        this.fitPage();
        this.emitState();
    }

    /** Paints the pictures of `drawing` once they are loaded, if it is still the one shown. */
    showPictures(drawing: Drawing) {
        if (this.isDestroyed) return;
        for (const { id, items } of drawing.layers) {
            if (items.some(({ brush }) => brush === "image")) this.pixels.repaint(id);
        }
        this.requestDraw();
        this.emitState();
    }

    getDrawing() {
        return this.drawing;
    }

    /** Replaces the drawing in one step that can be undone. */
    replaceDrawing(drawing: Drawing) {
        this.selection = undefined;
        this.activeLayerId = drawing.layers[drawing.layers.length - 1].id;
        this.commit(drawing);
    }

    setFormat(format: PageFormat) {
        if (format !== this.drawing.format) this.commit({ ...this.drawing, format });
    }

    undo() {
        this.step(this.undoStack, this.redoStack);
    }

    redo() {
        this.step(this.redoStack, this.undoStack);
    }

    private step(from: Drawing[], to: Drawing[]) {
        const drawing = !this.gesture && !this.isReadOnly ? from.pop() : undefined;
        if (!drawing) return;
        to.push(this.drawing);
        this.lastEdit = { key: "", at: 0 };
        this.selection = undefined;
        this.show(drawing);
    }

    /** Shows a changed drawing. Changes with the same `key` in quick succession are one undo step. */
    private commit(drawing: Drawing, key = "") {
        if (this.isReadOnly) return;
        const now = performance.now();
        const isMerged = !!key && key === this.lastEdit.key && now - this.lastEdit.at < UNDO_MERGE_TIME;
        if (!isMerged) this.pushUndo(this.drawing);
        this.lastEdit = { key, at: now };
        this.show(drawing);
    }

    private pushUndo(drawing: Drawing) {
        this.undoStack.push(drawing);
        if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
        this.redoStack = [];
    }

    private show(drawing: Drawing) {
        const hasNewPage = drawing.format !== this.drawing.format;
        this.drawing = drawing;
        if (!drawing.layers.some(({ id }) => id === this.activeLayerId)) {
            this.activeLayerId = drawing.layers[drawing.layers.length - 1].id;
        }
        if (hasNewPage) this.resetPixels();
        this.pixels.sync(drawing.layers);
        if (hasNewPage) this.fitPage();
        this.requestDraw();
        this.emitState();
        this.callbacks.onChange();
    }

    private resetPixels() {
        this.pixels.destroy();
        this.pixels = new LayerPixels(this.drawing.format);
        for (const { canvas } of this.liveCanvases) canvas.width = canvas.height = 0;
        this.liveCanvases = [ 0, 1, 2 ].map(() =>
            getContext(createCanvas(this.pixels.width, this.pixels.height)));
    }

    private emitState() {
        if (this.isDestroyed) return;
        this.callbacks.onStateChange({
            drawing: this.drawing,
            activeLayerId: this.activeLayerId,
            tool: this.tool,
            selectedItem: this.getSelectedItem(),
            canUndo: this.undoStack.length > 0,
            canRedo: this.redoStack.length > 0,
            zoom: this.view.zoom,
            lastStroke: this.lastStroke
        });
    }

    //#endregion

    //#region Tools and settings

    setReadOnly(isReadOnly: boolean) {
        if (this.isReadOnly === isReadOnly) return;
        this.isReadOnly = isReadOnly;
        this.cancelGesture();
        this.select(undefined);
    }

    setSettings(settings: IllustrationSettings) {
        this.settings = settings;
        this.requestDraw();
    }

    setTool(tool: Tool) {
        if (tool === "pick" && this.tool !== "pick") this.toolBeforePick = this.tool;
        this.tool = tool;
        this.select(undefined);
    }

    /** Whether a touch now counts as a palm, for the controls that lie around the page. */
    isPenNear() {
        return this.input.isPenNear();
    }

    private getBrush() {
        return DRAWING_BRUSHES.find((brush) => brush === this.tool);
    }

    //#endregion

    //#region Layers

    setActiveLayer(id: string) {
        this.activeLayerId = id;
        this.emitState();
    }

    /** Adds `layers` above the active one and makes the top one active. */
    addLayers(layers: Layer[], atTop = false) {
        const index = this.drawing.layers.findIndex(({ id }) => id === this.activeLayerId);
        const position = atTop ? this.drawing.layers.length : index + 1;
        this.selection = undefined;
        this.activeLayerId = layers[layers.length - 1].id;
        this.commit({ ...this.drawing, layers: this.drawing.layers.toSpliced(position, 0, ...layers) });
    }

    changeLayer(id: string, changes: Partial<Layer>, undoKey?: string) {
        this.commit({
            ...this.drawing,
            layers: this.drawing.layers.map((layer) => (layer.id === id ? { ...layer, ...changes } : layer))
        }, undoKey);
    }

    /** Moves a layer up by `step` layers, or down by a negative number of them. */
    moveLayer(id: string, step: number) {
        const { layers } = this.drawing;
        const from = layers.findIndex((layer) => layer.id === id);
        const to = clamp(from + step, 0, layers.length - 1);
        if (from < 0 || to === from) return;
        this.selection = undefined;
        this.commit({ ...this.drawing, layers: layers.toSpliced(from, 1).toSpliced(to, 0, layers[from]) });
    }

    removeLayer(id: string) {
        const { layers } = this.drawing;
        const index = layers.findIndex((layer) => layer.id === id);
        if (index < 0 || layers.length === 1) return;
        this.selection = undefined;
        if (id === this.activeLayerId) this.activeLayerId = (layers[index - 1] ?? layers[index + 1]).id;
        this.commit({ ...this.drawing, layers: layers.toSpliced(index, 1) });
    }

    /** Draws a small picture of a layer that fills `canvas`. */
    drawLayerThumbnail(canvas: HTMLCanvasElement, layerId: string) {
        const ctx = getContext(canvas);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const source = this.pixels.getContext(layerId).canvas;
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    }

    private getActiveLayer() {
        return this.drawing.layers.find(({ id }) => id === this.activeLayerId) ?? this.drawing.layers[0];
    }

    //#endregion

    //#region View

    fitPage() {
        const { w, h } = getPageSize(this.drawing.format);
        const { clientWidth, clientHeight } = this.canvas;
        if (!clientWidth || !clientHeight) return;
        const zoom = clamp(Math.min(
            (clientWidth - 2 * FIT_MARGIN) / w, (clientHeight - 2 * FIT_MARGIN) / h
        ), MIN_ZOOM, MAX_ZOOM);
        this.setView({ x: (clientWidth - w * zoom) / 2, y: (clientHeight - h * zoom) / 2, zoom });
        this.isFitted = true;
    }

    /** Zooms around a point of the canvas, or around its middle. */
    zoomBy(factor: number) {
        this.zoomAt(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2, factor);
    }

    private zoomAt(x: number, y: number, factor: number) {
        const zoom = clamp(this.view.zoom * factor, MIN_ZOOM, MAX_ZOOM);
        const ratio = zoom / this.view.zoom;
        this.setView({ x: x - (x - this.view.x) * ratio, y: y - (y - this.view.y) * ratio, zoom });
    }

    private setView(view: { x: number, y: number, zoom: number }) {
        const isZoomed = view.zoom !== this.view.zoom;
        this.view = view;
        this.isFitted = false;
        this.requestDraw();
        if (isZoomed) this.emitState();
    }

    private toPage(x: number, y: number) {
        return { x: (x - this.view.x) / this.view.zoom, y: (y - this.view.y) / this.view.zoom };
    }

    /** Shows the size of the brush in the middle of the page for a moment. */
    previewBrushSize() {
        const { clientWidth, clientHeight } = this.canvas;
        this.showCursor({ x: clientWidth / 2, y: clientHeight / 2 });
        clearTimeout(this.previewTimer);
        this.previewTimer = setTimeout(() => this.showCursor(undefined), BRUSH_PREVIEW_TIME);
    }

    private showCursor(position: { x: number, y: number } | undefined) {
        if (!position && !this.cursor) return;
        this.cursor = position;
        this.requestDraw();
    }

    //#endregion

    //#region Drawing the view

    private requestDraw() {
        if (this.isDestroyed) return;
        this.frame ??= requestAnimationFrame(() => {
            this.frame = undefined;
            this.draw();
        });
    }

    private draw({ hasOverlays = true } = {}) {
        const { canvas, ctx, view } = this;
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const width = Math.round(canvas.clientWidth * ratio);
        const height = Math.round(canvas.clientHeight * ratio);
        if (!width || !height) return;
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        resetContext(ctx);
        ctx.clearRect(0, 0, width, height);
        ctx.setTransform(ratio * view.zoom, 0, 0, ratio * view.zoom, ratio * view.x, ratio * view.y);

        const { w, h } = getPageSize(this.drawing.format);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.clip();
        this.finishLivePaint();
        this.drawLayers(ctx, w, h);
        this.drawLiveOutline();
        ctx.restore();
        if (!hasOverlays) return;
        if (this.settings.guides) this.drawGuides(w, h);
        const item = this.getSelectedItem();
        if (item) this.drawHandles(item);
        this.drawCursor();
    }

    /** Draws the page with its layers and the live stroke into a page of `w` by `h`. */
    private drawLayers(ctx: CanvasRenderingContext2D, w: number, h: number) {
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, w, h);
        const live = this.gesture?.mode === "stroke" ? this.gesture.item : undefined;
        for (const layer of this.drawing.layers) {
            if (!layer.visible) continue;
            ctx.globalCompositeOperation = layer.blend;
            ctx.globalAlpha = layer.opacity;
            ctx.drawImage(this.pixels.getContext(layer.id).canvas, 0, 0, w, h);
            if (!live || live.brush === "eraser" || layer.id !== this.activeLayerId) continue;
            ctx.globalAlpha = layer.opacity * live.opacity * BRUSHES[live.brush].opacity;
            if (getBlend(live) === "multiply") ctx.globalCompositeOperation = "multiply";
            ctx.drawImage(this.liveCanvases[2].canvas, 0, 0, w, h);
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
    }

    private drawLiveOutline() {
        if (this.gesture?.mode !== "outline" || this.gesture.pts.length < 12) return;
        const { ctx, settings, gesture: { pts } } = this;
        const path = getShapePath({ brush: "flat", pts, color: "", size: 0, opacity: 1, seed: 1 });
        ctx.globalAlpha = 0.45;
        ctx.fillStyle = settings.color;
        ctx.fill(path);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = ACCENT;
        ctx.lineWidth = 1.5 / this.view.zoom;
        ctx.stroke(path);
    }

    /** Draws the trim edge, the margin that keeps text safe and the fold of a spread. */
    private drawGuides(w: number, h: number) {
        const { ctx, view: { zoom } } = this;
        const drawGuide = (color: string, dash: number[], addPath: () => void) => {
            ctx.strokeStyle = color;
            ctx.lineWidth = 1 / zoom;
            ctx.setLineDash(dash.map((length) => length / zoom));
            ctx.beginPath();
            addPath();
            ctx.stroke();
            ctx.setLineDash([]);
        };
        const margin = BLEED + DPI / 2;
        const addTrim = () => ctx.rect(BLEED, BLEED, w - 2 * BLEED, h - 2 * BLEED);
        ctx.fillStyle = "#0000000d";
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        addTrim();
        ctx.fill("evenodd");
        drawGuide(TRIM_COLOR, [], addTrim);
        drawGuide(`${ACCENT}99`, [ 5, 5 ], () => ctx.rect(margin, margin, w - 2 * margin, h - 2 * margin));
        if (!PAGE_FORMATS[this.drawing.format].isSpread) return;
        drawGuide(TRIM_COLOR, [ 8, 5 ], () => {
            ctx.moveTo(w / 2, 0);
            ctx.lineTo(w / 2, h);
        });
    }

    private drawHandles(item: PaintItem) {
        const { ctx, selection } = this;
        const unit = 1 / this.view.zoom;
        const { pts } = item;
        ctx.strokeStyle = ACCENT;
        ctx.lineWidth = 1.5 * unit;
        if (isShape(item)) {
            ctx.stroke(getShapePath(item));
        } else {
            ctx.beginPath();
            for (let i = 0; i < pts.length; i += 4) ctx.lineTo(pts[i], pts[i + 1]);
            ctx.stroke();
        }
        const drawHandle = (x: number, y: number, r: number, color: string) => {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(x, y, r, 0, 2 * Math.PI);
            ctx.fill();
            ctx.stroke();
        };
        if (item.grad) {
            const [ x1, y1, x2, y2 ] = item.grad;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
            drawHandle(x1, y1, 10 * unit, item.color);
            drawHandle(x2, y2, 10 * unit, item.color2 ?? item.color);
        }
        for (const i of selection?.anchors ?? []) drawHandle(pts[i * 4], pts[i * 4 + 1], 6 * unit, "#fff");
    }

    /** Draws a ring as wide as the brush where the pencil or the mouse hovers. */
    private drawCursor() {
        const brush = this.getBrush();
        if (!this.cursor || !brush || this.isReadOnly) return;
        const { ctx } = this;
        const { x, y } = this.toPage(this.cursor.x, this.cursor.y);
        ctx.beginPath();
        ctx.arc(x, y, this.settings.sizes[brush] / 2, 0, 2 * Math.PI);
        ctx.strokeStyle = "#0007";
        ctx.lineWidth = 1 / this.view.zoom;
        ctx.stroke();
    }

    /** The preview picture that the note keeps: the page as a small JPEG inside an SVG. */
    exportPreview() {
        const { w, h } = getPageSize(this.drawing.format);
        const scale = PREVIEW_SIDE / Math.max(w, h);
        const canvas = createCanvas(Math.round(w * scale), Math.round(h * scale));
        const ctx = getContext(canvas);
        ctx.imageSmoothingQuality = "high";
        this.drawLayers(ctx, canvas.width, canvas.height);
        return wrapPreview(canvas.toDataURL("image/jpeg", 0.85), canvas.width, canvas.height);
    }

    //#endregion

    //#region Gestures

    private startGesture(points: SurfacePoint[]) {
        const [ { x, y } ] = points;
        const position = this.toPage(x, y);
        switch (this.tool) {
            case "reshape":
                this.gesture = this.startReshape(position.x, position.y);
                return;
            case "pick":
                this.gesture = { mode: "pick" };
                this.pickColor(x, y);
                return;
            case "shape":
                if (!this.checkLayerVisible()) return;
                this.gesture = { mode: "outline", pts: [] };
                break;
            default:
                if (!this.checkLayerVisible()) return;
                this.gesture = this.startStroke(this.tool);
        }
        for (const point of points) this.addPoint(point);
        this.requestDraw();
    }

    private continueGesture(points: SurfacePoint[]) {
        const { gesture } = this;
        const { x, y } = points[points.length - 1];
        switch (gesture?.mode) {
            case "stroke":
            case "outline":
                for (const point of points) this.addPoint(point);
                this.requestDraw();
                break;
            case "pick": this.pickColor(x, y); break;
            case "anchor":
            case "gradient":
            case "move": {
                const position = this.toPage(x, y);
                this.reshape(gesture, position.x, position.y);
                break;
            }
        }
    }

    private endGesture() {
        const { gesture } = this;
        switch (gesture?.mode) {
            case "stroke": this.finishStroke(gesture.item, gesture.painter); break;
            case "outline": this.finishOutline(gesture.pts); break;
            case "pick":
                this.gesture = undefined;
                this.setTool(this.toolBeforePick);
                break;
            case "anchor":
            case "gradient":
            case "move": this.finishReshape(gesture); break;
        }
        this.gesture = undefined;
    }

    private cancelGesture() {
        const { gesture } = this;
        this.gesture = undefined;
        if (gesture?.mode === "stroke" && gesture.item.brush === "eraser") {
            this.pixels.repaint(this.activeLayerId);
        }
        if (gesture && "before" in gesture && gesture.before) {
            this.drawing = gesture.before;
            this.pixels.sync(this.drawing.layers);
        }
        this.requestDraw();
    }

    private checkLayerVisible() {
        const { visible, name } = this.getActiveLayer();
        if (!visible) {
            this.gesture = { mode: "none" };
            this.callbacks.onHiddenLayer(name);
        }
        return visible;
    }

    //#endregion

    //#region Strokes and shapes

    private startStroke(brush: DrawingBrush): Gesture {
        const { settings, pixels: { scale } } = this;
        const item: PaintItem = {
            brush, pts: [], color: settings.color, size: settings.sizes[brush],
            opacity: settings.opacities[brush], seed: Math.floor(Math.random() * 1e9)
        };
        let [ a, b ] = this.liveCanvases;
        if (brush === "eraser") {
            a = b = this.pixels.getContext(this.activeLayerId);
            resetContext(a, scale);
            a.globalCompositeOperation = "destination-out";
        } else {
            for (const ctx of this.liveCanvases) {
                resetContext(ctx);
                ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
            }
            resetContext(a, scale);
            resetContext(b, scale);
        }
        return { mode: "stroke", item, painter: new StrokePainter(item, a, b) };
    }

    private addPoint(point: SurfacePoint) {
        const { gesture, settings } = this;
        if (gesture?.mode !== "stroke" && gesture?.mode !== "outline") return;
        const { zoom } = this.view;
        const { last } = gesture;
        let { x, y } = this.toPage(point.x, point.y);
        if (last) {
            x = last.x + (x - last.x) * (1 - settings.steadiness);
            y = last.y + (y - last.y) * (1 - settings.steadiness);
            if (Math.hypot(x - last.x, y - last.y) * zoom < MIN_POINT_DISTANCE) return;
        }
        let pressure: number;
        let tilt = 0;
        if (point.pointerType === "pen") {
            pressure = Math.pow(clamp(point.pressure, 0, 1), PRESSURE_CURVES[settings.pressure]);
            tilt = smoothstep(TILT_START, TILT_FULL, point.angle);
        } else if (last) {
            // A mouse or a finger has no pressure, so a fast stroke gets thinner.
            const speed = Math.hypot(x - last.x, y - last.y) * zoom / Math.max(1, point.at - last.at);
            const target = clamp(0.75 - speed * 0.18, 0.2, 0.75);
            pressure = last.pressure + (target - last.pressure) * 0.15;
        } else {
            pressure = 0.3;
        }
        gesture.last = { x, y, pressure, at: point.at };
        const saved: [ number, number, number, number ] = [
            roundUnits(x), roundUnits(y), Math.round(pressure * 1000) / 1000, Math.round(tilt * 100) / 100
        ];
        if (gesture.mode === "outline") {
            gesture.pts.push(...saved);
            return;
        }
        gesture.item.pts.push(...saved);
        gesture.painter.push(...saved);
        this.lastStroke = {
            pointerType: point.pointerType,
            pointCount: gesture.item.pts.length / 4,
            minPressure: Math.min(last && this.lastStroke ? this.lastStroke.minPressure : 1, point.pressure),
            maxPressure: Math.max(last && this.lastStroke ? this.lastStroke.maxPressure : 0, point.pressure),
            maxTilt: Math.max(last && this.lastStroke ? this.lastStroke.maxTilt : 0, tilt)
        };
    }

    /** Turns the stamps added since the last frame into paint. */
    private finishLivePaint() {
        if (this.gesture?.mode !== "stroke" || this.gesture.item.brush === "eraser") return;
        const { painter, item } = this.gesture;
        const region = painter.dirty && this.pixels.getRegion(painter.dirty);
        painter.dirty = undefined;
        if (!region) return;
        const [ a, b, out ] = this.liveCanvases;
        finishPaint(out, a, b, item, region, this.pixels.scale);
    }

    /** Keeps the live stroke. Its paint is already there, so only the layer takes it over. */
    private finishStroke(item: PaintItem, painter: StrokePainter) {
        painter.end();
        this.finishLivePaint();
        const layer = this.getActiveLayer();
        const items = [ ...layer.items, item ];
        const ctx = this.pixels.getContext(layer.id);
        resetContext(ctx);
        if (item.brush !== "eraser") {
            ctx.globalAlpha = item.opacity * BRUSHES[item.brush].opacity;
            ctx.globalCompositeOperation = getBlend(item);
            ctx.drawImage(this.liveCanvases[2].canvas, 0, 0);
            resetContext(ctx);
        }
        this.pixels.markDrawn(layer.id, items);
        this.gesture = undefined;
        this.changeLayer(layer.id, { items });
    }

    private finishOutline(pts: number[]) {
        this.gesture = undefined;
        this.requestDraw();
        // Fewer points give a smoother outline that is easier to reshape.
        const outline: number[] = [];
        for (let i = 0; i < pts.length; i += 4) {
            const [ x, y ] = [ pts[i], pts[i + 1] ];
            const [ lastX, lastY ] = outline.slice(-4);
            if (outline.length && Math.hypot(x - lastX, y - lastY) * this.view.zoom < 7) continue;
            outline.push(x, y, 0.5, 0);
        }
        if (outline.length < 12) return;
        const { color, color2, fill, opacities } = this.settings;
        const item: PaintItem = {
            brush: "flat", pts: outline, color, size: 20, opacity: opacities.shape, seed: 1
        };
        const layer = this.getActiveLayer();
        this.changeLayer(layer.id, { items: [ ...layer.items, fillShape(item, fill, color2) ] });
    }

    private pickColor(x: number, y: number) {
        this.draw({ hasOverlays: false });
        const ratio = this.canvas.width / this.canvas.clientWidth;
        const { data } = this.ctx.getImageData(Math.round(x * ratio), Math.round(y * ratio), 1, 1);
        this.requestDraw();
        if (data[3] !== 255) return;
        const digits = [ ...data.slice(0, 3) ].map((v) => v.toString(16).padStart(2, "0"));
        this.callbacks.onSettingsChange({ color: `#${digits.join("")}` });
    }

    //#endregion

    //#region Selection and reshaping

    /** Changes the selected item. */
    changeSelectedItem(changes: Partial<PaintItem>, undoKey?: string) {
        const item = this.getSelectedItem();
        if (item) this.replaceSelectedItem({ ...item, ...changes }, undoKey);
    }

    fillSelectedShape(fill: ShapeFill, color2: string) {
        const item = this.getSelectedItem();
        if (item) this.replaceSelectedItem(fillShape(item, fill, color2));
    }

    duplicateSelectedItem() {
        const item = this.getSelectedItem();
        const layer = this.getSelectedLayer();
        if (!item || !layer) return;
        this.changeLayer(layer.id, { items: [ ...layer.items, moveItem(item, 60, 60) ] });
        this.select({ layerId: layer.id, index: layer.items.length });
    }

    deleteSelectedItem() {
        const layer = this.getSelectedLayer();
        if (!layer || !this.selection) return;
        const { index } = this.selection;
        this.selection = undefined;
        this.changeLayer(layer.id, { items: layer.items.toSpliced(index, 1) });
    }

    /** Selects an item, whose layer becomes the active one, or clears the selection. */
    select(target: { layerId: string, index: number } | undefined) {
        this.selection = target && { ...target, anchors: [] };
        const item = this.getSelectedItem();
        if (this.selection && item) {
            this.selection.anchors = findAnchors(item);
            this.activeLayerId = this.selection.layerId;
            this.callbacks.onSettingsChange(getItemSettings(item));
        }
        this.requestDraw();
        this.emitState();
    }

    /** Selects the first item of a layer to be moved, such as a picture that was just added. */
    selectFirstItem(layerId: string) {
        this.setTool("reshape");
        this.select({ layerId, index: 0 });
    }

    private getSelectedLayer() {
        return this.drawing.layers.find(({ id }) => id === this.selection?.layerId);
    }

    private getSelectedItem(): PaintItem | undefined {
        return this.selection && this.getSelectedLayer()?.items[this.selection.index];
    }

    private replaceSelectedItem(item: PaintItem, undoKey?: string) {
        const layer = this.getSelectedLayer();
        if (!layer || !this.selection) return;
        this.changeLayer(layer.id, { items: layer.items.with(this.selection.index, item) }, undoKey);
    }

    private startReshape(x: number, y: number): Gesture {
        const item = this.getSelectedItem();
        const reach = HANDLE_REACH / this.view.zoom;
        if (item && this.selection) {
            const handles = this.selection.anchors.map((i) => [ item.pts[i * 4], item.pts[i * 4 + 1] ]);
            const anchor = findNearest(handles, x, y, reach);
            if (anchor >= 0) return { mode: "anchor", index: anchor, item, x, y };
            const ends = item.grad ? [ item.grad.slice(0, 2), item.grad.slice(2) ] : [];
            const end = findNearest(ends, x, y, reach);
            if (end >= 0) return { mode: "gradient", index: end, item, x, y };
        }
        const hit = this.findItemAt(x, y);
        const isSame = hit?.layerId === this.selection?.layerId && hit?.index === this.selection?.index;
        if (!isSame || !hit) this.select(hit);
        const selected = this.getSelectedItem();
        return selected ? { mode: "move", index: 0, item: selected, x, y } : { mode: "none" };
    }

    private findItemAt(x: number, y: number) {
        const reach = LINE_REACH / this.view.zoom;
        for (const { id: layerId, items, visible } of this.drawing.layers.toReversed()) {
            if (!visible) continue;
            const index = items.findLastIndex((item) => this.isItemAt(item, x, y, reach));
            if (index >= 0) return { layerId, index };
        }
        return undefined;
    }

    private isItemAt(item: PaintItem, x: number, y: number, reach: number) {
        const { brush, pts, size } = item;
        if (brush === "eraser" || brush === "cut") return false;
        const { x0, y0, x1, y1 } = getItemBox(item);
        if (x < x0 - reach || x > x1 + reach || y < y0 - reach || y > y1 + reach) return false;
        if (isShape(item)) {
            this.ctx.save();
            this.ctx.resetTransform();
            const isInside = this.ctx.isPointInPath(getShapePath(item), x, y);
            this.ctx.restore();
            return isInside;
        }
        for (let i = 0; i < pts.length; i += 4) {
            const j = Math.min(i + 4, pts.length - 4);
            const [ dx, dy ] = [ pts[j] - pts[i], pts[j + 1] - pts[i + 1] ];
            const along = ((x - pts[i]) * dx + (y - pts[i + 1]) * dy) / (dx * dx + dy * dy || 1);
            const u = clamp(along, 0, 1);
            const distance = Math.hypot(x - pts[i] - u * dx, y - pts[i + 1] - u * dy);
            if (distance < Math.max(reach, getRadius(brush, size, pts[i + 2], pts[i + 3]))) return true;
        }
        return false;
    }

    /** Follows a drag with the paint, or only at its end when painting takes too long. */
    private reshape(gesture: ReshapeGesture, x: number, y: number) {
        const { mode, item, index } = gesture;
        const [ dx, dy ] = [ x - gesture.x, y - gesture.y ];
        if (!gesture.before) {
            if (Math.hypot(dx, dy) * this.view.zoom < RESHAPE_SLOP) return;
            gesture.before = this.drawing;
        }
        if (mode === "anchor") {
            gesture.next = dragAnchor(item, this.selection?.anchors ?? [], index, dx, dy);
        } else if (mode === "move") {
            gesture.next = moveItem(item, dx, dy);
        } else {
            gesture.next = { ...item, grad: item.grad?.with(index * 2, x).with(index * 2 + 1, y) };
        }
        if (gesture.isPending || gesture.isSlow) return;
        gesture.isPending = true;
        requestAnimationFrame(() => {
            gesture.isPending = false;
            if (this.gesture !== gesture || this.isDestroyed) return;
            const start = performance.now();
            this.showReshaped(gesture);
            gesture.isSlow = performance.now() - start > SLOW_PAINT_TIME;
        });
    }

    private showReshaped({ next }: ReshapeGesture) {
        const { selection } = this;
        if (!next || !selection) return;
        const layers = this.drawing.layers.map((layer) => (layer.id === selection.layerId
            ? { ...layer, items: layer.items.with(selection.index, next) } : layer));
        this.drawing = { ...this.drawing, layers };
        this.pixels.sync(layers);
        this.requestDraw();
    }

    private finishReshape(gesture: ReshapeGesture) {
        if (!gesture.before) return;
        this.gesture = undefined;
        this.showReshaped(gesture);
        this.pushUndo(gesture.before);
        this.lastEdit = { key: "", at: 0 };
        this.emitState();
        this.callbacks.onChange();
    }

    //#endregion

}

/** `item` filled anew. A gradient runs from its top to its bottom. */
function fillShape(item: PaintItem, fill: ShapeFill, color2: string): PaintItem {
    const { grad: _grad, color2: _color2, ...shape } = item;
    const filled: PaintItem = { ...shape, brush: fill === "wash" ? "wash" : "flat" };
    if (fill !== "gradient") return filled;
    const { x0, y0, x1, y1 } = getItemBox(item);
    const x = (x0 + x1) / 2;
    return { ...filled, grad: [ x, y0, x, y1 ], color2 };
}

/** The colors and the fill of an item, which the controls show once it is selected. */
function getItemSettings({ brush, color, color2, grad }: PaintItem) {
    const settings: Partial<IllustrationSettings> = {};
    if (brush === "image") return settings;
    settings.color = color;
    if (color2) settings.color2 = color2;
    if (brush === "flat" || brush === "wash") settings.fill = grad ? "gradient" : brush;
    return settings;
}

/** The index of the point closest to (`x`, `y`) within `reach`, or -1. */
function findNearest(points: number[][], x: number, y: number, reach: number) {
    let nearest = -1;
    let distance = reach;
    for (const [ index, [ px, py ] ] of points.entries()) {
        const d = Math.hypot(px - x, py - y);
        if (d >= distance) continue;
        distance = d;
        nearest = index;
    }
    return nearest;
}
