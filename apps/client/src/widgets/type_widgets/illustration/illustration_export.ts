import {
    BLEED, clamp, DPI, type Drawing, getPageSize, type Layer, PAGE_FORMATS, type PaintItem, roundUnits
} from "./illustration_document";
import { freeCanvas, freeScratch, renderItems } from "./paint_engine";
import {
    BRUSHES, getBlend, getOutlineCurves, getRadius, isShape, splitRings, walkItem, Walker
} from "./paint_geometry";
import { createCanvas, getContext } from "./paint_textures";

/** The height of the bands a page is drawn in, as an iPad limits the canvas memory of a page. */
const BAND_HEIGHT = 512;

export interface PngOptions {
    /** Leaves the bleed out. */
    isTrimmed?: boolean;
    /** Receives the share of the page that is drawn, from 0 to 1. */
    onProgress?(share: number): void;
}

/** Draws the page at 300 dpi as a PNG. The pictures of `drawing` must be loaded. */
export async function exportPng(drawing: Drawing, { isTrimmed, onProgress }: PngOptions = {}) {
    let page = await renderPage(drawing, onProgress);
    if (isTrimmed) {
        const { width, height } = PAGE_FORMATS[drawing.format];
        const trimmed = createCanvas(width * DPI, height * DPI);
        getContext(trimmed).drawImage(page, -Math.round(BLEED), -Math.round(BLEED));
        freeCanvas(page);
        page = trimmed;
    }
    const blob = await toBlob(page, "image/png");
    freeCanvas(page);
    return addPrintResolution(blob);
}

async function renderPage({ format, layers }: Drawing, onProgress?: (share: number) => void) {
    const { w, h } = getPageSize(format);
    const page = createCanvas(w, h);
    const out = getContext(page);
    const band = getContext(createCanvas(w, BAND_HEIGHT));
    out.fillStyle = "#fff";
    out.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += BAND_HEIGHT) {
        onProgress?.(y / h);
        // Lets the page show the progress.
        await new Promise((resolve) => setTimeout(resolve));
        const height = Math.min(BAND_HEIGHT, h - y);
        for (const layer of layers) {
            if (!layer.visible) continue;
            renderItems(band, layer.items, 1, { x: 0, y, w, h: height }, 0, y);
            out.globalAlpha = layer.opacity;
            out.globalCompositeOperation = layer.blend;
            out.drawImage(band.canvas, 0, 0, w, height, 0, y, w, height);
        }
    }
    freeCanvas(band.canvas);
    freeScratch();
    return page;
}

function toBlob(canvas: HTMLCanvasElement, type: string) {
    return new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("The device could not encode a picture of this size."));
    }, type));
}

/** Adds the PNG chunk that says 300 dpi, so that layout apps place the picture at its real size. */
export function addPrintResolution(png: Blob) {
    const pixelsPerMeter = Math.round(DPI / 0.0254);
    const chunk = new DataView(new ArrayBuffer(21));
    chunk.setUint32(0, 9);
    for (const [ i, char ] of [ ..."pHYs" ].entries()) chunk.setUint8(4 + i, char.charCodeAt(0));
    chunk.setUint32(8, pixelsPerMeter);
    chunk.setUint32(12, pixelsPerMeter);
    chunk.setUint8(16, 1);
    let crc = -1;
    for (let i = 4; i < 17; i++) {
        crc ^= chunk.getUint8(i);
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    chunk.setUint32(17, ~crc >>> 0);
    // The chunk goes after the signature and the header, which take 33 bytes.
    return new Blob([ png.slice(0, 33), chunk.buffer, png.slice(33) ], { type: "image/png" });
}

/** Wraps a JPEG data URL in the SVG that the note keeps as its preview picture. */
export function wrapPreview(jpegUrl: string, width: number, height: number) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"`
        + ` viewBox="0 0 ${width} ${height}"><image width="${width}" height="${height}"`
        + ` href="${jpegUrl}"/></svg>`;
}

/**
 * Writes the page as shapes for vector apps, in flat color without the texture of the paint. The
 * pictures of `drawing` must be data URLs, which `embedPictures()` makes.
 */
export function exportSvg({ format, layers }: Drawing) {
    const { w, h } = getPageSize(format);
    const defs: string[] = [];
    const groups = layers.map((layer, index) => writeLayer(layer, index, defs, w, h));
    return [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w / DPI}in" height="${h / DPI}in" viewBox="0 0 ${w} ${h}">`,
        `<defs>${defs.join("\n")}</defs>`,
        `<rect width="${w}" height="${h}" fill="#fff"/>`,
        ...groups,
        `</svg>`,
        ""
    ].join("\n");
}

function writeLayer(layer: Layer, index: number, defs: string[], w: number, h: number) {
    let content = "";
    let holes = "";
    // Eraser strokes in a row share one mask over all that lies under them.
    const applyHoles = () => {
        if (!holes) return;
        const id = `erase${defs.length + 1}`;
        defs.push(`<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="${w}" height="${h}">`
            + `<rect width="${w}" height="${h}" fill="#fff"/><g fill="#000">${holes}</g></mask>`);
        content = `<g mask="url(#${id})">${content}</g>\n`;
        holes = "";
    };
    for (const item of layer.items) {
        if (item.brush === "eraser" || item.brush === "cut") {
            holes += `<path d="${getPathData(item)}"/>`;
            continue;
        }
        applyHoles();
        content += item.brush === "image" ? writePicture(item) : writePaint(item, defs);
    }
    applyHoles();
    const style = `isolation:isolate;mix-blend-mode:${layer.blend === "multiply" ? "multiply" : "normal"}`;
    return `<g id="layer-${index + 1}" data-name="${escapeXml(layer.name)}" opacity="${layer.opacity}"`
        + ` style="${style}"${layer.visible ? "" : ` display="none"`}>\n${content}</g>`;
}

function writePicture({ pts, opacity, src = "" }: PaintItem) {
    const [ x, y, right, bottom ] = [ pts[0], pts[1], pts[8], pts[9] ];
    return `<image x="${roundUnits(x)}" y="${roundUnits(y)}" width="${roundUnits(right - x)}"`
        + ` height="${roundUnits(bottom - y)}" preserveAspectRatio="none" opacity="${opacity}"`
        + ` href="${escapeXml(src)}"/>\n`;
}

/** The share of the color of a wash that its middle keeps, as SVG gives a stroke one opacity. */
const POOLED_OPACITY = 0.65;

function writePaint(item: PaintItem, defs: string[]) {
    let fill = item.color;
    if (item.grad) {
        const id = `gradient${defs.length + 1}`;
        const [ x1, y1, x2, y2 ] = item.grad.map(roundUnits);
        defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}"`
            + ` x2="${x2}" y2="${y2}"><stop offset="0" stop-color="${item.color}"/>`
            + `<stop offset="1" stop-color="${item.color2 ?? item.color}"/></linearGradient>`);
        fill = `url(#${id})`;
    }
    const { opacity: brushOpacity, pool } = BRUSHES[item.brush];
    let opacity = item.opacity * brushOpacity;
    if (pool) opacity *= POOLED_OPACITY;
    if (item.brush === "pencil") opacity *= getPencilDarkness(item.pts);
    const blend = getBlend(item) === "multiply" ? ` style="mix-blend-mode:multiply"` : "";
    const rule = item.evenodd ? ` fill-rule="evenodd"` : "";
    return `<path fill="${fill}" fill-opacity="${Math.round(clamp(opacity, 0, 1) * 100) / 100}"`
        + `${blend}${rule} d="${getPathData(item)}"/>\n`;
}

/** How dark a pencil stroke is on average. */
function getPencilDarkness(pts: number[]) {
    const getMean = (offset: number) =>
        pts.reduce((sum, v, i) => (i % 4 === offset ? sum + v : sum), 0) / (pts.length / 4);
    return (0.35 + 0.6 * getMean(2)) / (1 + 1.5 * getMean(3));
}

function getPathData(item: PaintItem) {
    return isShape(item) ? splitRings(item).map(writeOutline).join("") : writeStroke(item);
}

function writeOutline(pts: number[]) {
    const curves = getOutlineCurves(pts).map(([ x, y, ...curve ], i) =>
        `${i ? "" : `M${roundUnits(x)} ${roundUnits(y)}`}C${curve.map(roundUnits).join(" ")}`);
    return `${curves.join("")}Z`;
}

/** The outline of a stroke as one closed path with round ends. */
function writeStroke(item: PaintItem) {
    const line: { x: number, y: number, r: number }[] = [];
    const getItemRadius = (p: number, t: number) => getRadius(item.brush, item.size, p, t);
    walkItem(item, new Walker(
        (p, t) => Math.max(3, getItemRadius(p, t) * 0.8),
        (x, y, p, t) => line.push({ x, y, r: getItemRadius(p, t) })
    ));
    if (line.length < 3) return line.map(writeCircle).join("");

    const left: number[] = [];
    const right: number[] = [];
    for (const [ i, { x, y, r } ] of line.entries()) {
        const a = line[Math.max(0, i - 1)];
        const b = line[Math.min(line.length - 1, i + 1)];
        const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const nx = -(b.y - a.y) / length * r;
        const ny = (b.x - a.x) / length * r;
        left.push(x + nx, y + ny, 0, 0);
        right.unshift(x - nx, y - ny, 0, 0);
    }
    const end = line.length - 1;
    return writeOutline([
        ...left, ...getCap(line[end], line[end - 1]), ...right, ...getCap(line[0], line[1])
    ]);
}

/** The points around the end `tip` of a stroke, away from the point `inner` before it. */
function getCap(tip: { x: number, y: number, r: number }, inner: { x: number, y: number }) {
    const angle = Math.atan2(tip.y - inner.y, tip.x - inner.x);
    return [ 1, 2, 3, 4, 5 ].flatMap((i) => {
        const turn = angle + Math.PI / 2 - (i * Math.PI) / 6;
        return [ tip.x + tip.r * Math.cos(turn), tip.y + tip.r * Math.sin(turn), 0, 0 ];
    });
}

function writeCircle({ x, y, r }: { x: number, y: number, r: number }) {
    const radius = roundUnits(r);
    const arc = (dx: number) => `a${radius} ${radius} 0 1 0 ${dx} 0`;
    return `M${roundUnits(x - r)} ${roundUnits(y)}${arc(2 * radius)}${arc(-2 * radius)}Z`;
}

function escapeXml(text: string) {
    return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
