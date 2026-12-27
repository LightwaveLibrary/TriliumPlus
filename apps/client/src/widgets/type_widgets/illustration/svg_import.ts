import DOMPurify from "dompurify";

import {
    clamp, createLayer, DPI, type Layer, MAX_LAYERS, MAX_NAME_LENGTH, type PageFormat, type PaintItem,
    PICTURE_DATA_URL, roundUnits
} from "./illustration_document";
import {
    createPictureImport, findFormat, type ImportedFile, ImportError, placeOnPage
} from "./illustration_import";
import { decodePicture } from "./paint_engine";
import { createCanvas, getContext } from "./paint_textures";
import { getPictureCorners } from "./reshape";
import { type Outline, tracePath } from "./svg_path";

/** The left, the top, the width and the height of a `viewBox`. */
type ViewBox = [ number, number, number, number ];

/** The inches in each unit of length that an SVG can give its size in. */
const INCHES: Partial<Record<string, number>> = {
    "in": 1, "cm": 1 / 2.54, "mm": 1 / 25.4, "pt": 1 / 72, "pc": 1 / 6, "px": 1 / 96, "": 1 / 96
};

/** Reads an SVG as layers of shapes and lines, or as a picture when shapes cannot show it. */
export async function readSvg(text: string, name: string): Promise<ImportedFile> {
    const root = parseSvg(text);
    const width = readInches(root.getAttribute("width"));
    const height = readInches(root.getAttribute("height"));
    const view = readViewBox(root) ?? (width && height ? [ 0, 0, width * 96, height * 96 ] as ViewBox : undefined);
    if (!view) throw new ImportError("no_size");
    root.setAttribute("viewBox", view.join(" "));

    // Apps write the size in real units, as 72 or 96 units an inch, or as the pixels of the page.
    const size: [ number, number ] = [ view[2], view[3] ];
    const match = findFormat([
        [ width * DPI, height * DPI ],
        ...[ DPI / 72, DPI / 96, 1 ].map((q): [ number, number ] => [ size[0] * q, size[1] * q ])
    ]);

    const layers = convertSvg(root, view, name);
    if (layers) {
        if (!layers.length) throw new ImportError("empty");
        return {
            kind: "shapes",
            layerCount: layers.length,
            format: match?.format,
            async getLayers(format: PageFormat) {
                const place = placeOnPage(...size, match, format);
                const scale = place.w / view[2];
                const [ dx, dy ] = [ place.x - view[0] * scale, place.y - view[1] * scale ];
                return layers.map((layer) => ({
                    ...layer, items: layer.items.map((item) => placeItem(item, scale, dx, dy))
                }));
            }
        };
    }

    const target = placeOnPage(...size, match, match?.format ?? "square");
    root.setAttribute("width", String(Math.round(target.w)));
    root.setAttribute("height", String(Math.round(target.h)));
    const source = new XMLSerializer().serializeToString(root);
    const url = URL.createObjectURL(new Blob([ source ], { type: "image/svg+xml" }));
    try {
        return createPictureImport(await decodePicture(url), name, { size, match });
    } catch {
        throw new ImportError("invalid_svg");
    } finally {
        URL.revokeObjectURL(url);
    }
}

function readInches(value: string | null) {
    const [ , number, unit ] = /^\s*([\d.]+)\s*(in|cm|mm|pt|pc|px|)\s*$/.exec(value ?? "") ?? [];
    return number ? Number(number) * (INCHES[unit] ?? 0) : 0;
}

function readViewBox(root: Element): ViewBox | undefined {
    const [ x, y, w, h ] = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
    return [ x, y, w, h ].every(Number.isFinite) && w > 0 && h > 0 ? [ x, y, w, h ] : undefined;
}

/** Parses an SVG without anything that runs code or loads something from outside the file. */
export function parseSvg(text: string) {
    const parsed = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
    if (parsed.localName !== "svg" || parsed.querySelector("parsererror")) {
        throw new ImportError("invalid_svg");
    }
    const purifier = DOMPurify(window);
    purifier.addHook("uponSanitizeAttribute", (_node, data) => {
        const isLink = /(^|:)href$/i.test(data.attrName);
        const staysInFile = /^\s*(#|data:image\/(png|jpeg|webp);base64,)/i.test(data.attrValue);
        if ((isLink && !staysInFile) || LOADS_FROM_OUTSIDE.test(data.attrValue)) data.keepAttr = false;
    });
    // The HTML parser of DOMPurify knows the case of SVG names, but not the prefix of this one.
    for (const element of parsed.querySelectorAll("*")) {
        const label = element.getAttribute("inkscape:label");
        if (label) element.setAttribute("data-name", label);
    }
    const root = purifier.sanitize(new XMLSerializer().serializeToString(parsed), {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: [ "use" ],
        ADD_ATTR: [ "data-name", "mask" ],
        FORBID_TAGS: [ "animate", "animateMotion", "animateTransform", "set", "a", "image-set" ],
        KEEP_CONTENT: true,
        RETURN_DOM: true
    })?.querySelector("svg");
    if (!root) throw new ImportError("invalid_svg");
    for (const style of root.querySelectorAll("style")) {
        const css = style.textContent ?? "";
        if (/@import|\\/i.test(css) || LOADS_FROM_OUTSIDE.test(css)) style.remove();
    }
    return root;
}

/** A CSS `url()` that is not a reference to an element of the same file. */
const LOADS_FROM_OUTSIDE = /url\(\s*(?!["']?\s*#)|image-set\(/i;

/** Thrown for a part of an SVG that shapes cannot show, which makes all of it a picture. */
class UnsupportedError extends Error {}

const IGNORED_ELEMENTS = [ "defs", "style", "title", "desc", "metadata" ];

interface Conversion {
    svg: SVGSVGElement;
    /** Turns screen positions into units of the `viewBox`. */
    base: DOMMatrix;
    /** The longest distance between two points of a curve. */
    step: number;
    items: PaintItem[];
}

/**
 * Turns an SVG into layers in the units of its `viewBox`, or returns `undefined` if part of it cannot
 * be shown with shapes. The SVG is laid out in a shadow root, which keeps its styles inside.
 */
function convertSvg(root: Element, view: ViewBox, name: string): Layer[] | undefined {
    if (root.querySelector("text,use,pattern,filter,svg,switch,symbol,marker")) return undefined;
    const host = document.createElement("div");
    host.className = "illustration-svg-host";
    const svg = document.importNode(root, true) as unknown as SVGSVGElement;
    host.attachShadow({ mode: "closed" }).append(svg);
    document.body.append(host);
    try {
        const base = toMatrix(svg.getScreenCTM()).inverse();
        const layers: Layer[] = [];
        /** The layer of the shapes that lie outside a group, until the next group. */
        let looseLayer: Layer | undefined;
        for (const [ index, node ] of getDrawnChildren(findLayerParent(svg)).entries()) {
            if (index === 0 && isBackground(node, view)) continue;
            const style = getComputedStyle(node);
            const isGroup = node.localName === "g";
            const isVisible = style.display !== "none";
            // A hidden element has no position, so a hidden layer is measured shown.
            if (!isVisible) node.style.display = "inline";
            let layer = isGroup ? undefined : looseLayer;
            if (!layer) {
                const groupName = node.getAttribute("data-name") || node.id;
                layer = createLayer((isGroup && groupName || name).slice(0, MAX_NAME_LENGTH));
                layer.visible = isVisible;
                if (isGroup) {
                    layer.opacity = Number(style.opacity);
                    if (style.mixBlendMode === "multiply") layer.blend = "multiply";
                }
                layers.push(layer);
            }
            looseLayer = isGroup ? undefined : layer;
            convertNode(node, { svg, base, step: view[2] / 220, items: layer.items }, 1, isGroup);
        }
        return layers.filter(({ items }) => items.length).slice(0, MAX_LAYERS);
    } catch (e) {
        if (e instanceof UnsupportedError) return undefined;
        throw e;
    } finally {
        host.remove();
    }
}

function getDrawnChildren(node: Element) {
    return ([ ...node.children ] as SVGElement[])
        .filter(({ localName }) => !IGNORED_ELEMENTS.includes(localName));
}

/** The element whose children are the layers: the SVG, or the only group in it that holds groups. */
function findLayerParent(svg: Element): Element {
    let parent = svg;
    for (;;) {
        const [ only, ...others ] = getDrawnChildren(parent);
        const isWrapper = only?.localName === "g" && !others.length && !only.hasAttribute("mask")
            && getDrawnChildren(only).filter(({ localName }) => localName === "g").length > 1;
        if (!isWrapper) return parent;
        parent = only;
    }
}

/** Browsers disagree on whether the matrix of an SVG element is a `DOMMatrix`. */
function toMatrix(matrix: DOMMatrix | SVGMatrix | null) {
    if (!matrix) throw new UnsupportedError();
    const { a, b, c, d, e, f } = matrix;
    return new DOMMatrix([ a, b, c, d, e, f ]);
}

/** Whether `node` is the white page that exported SVG files start with. */
function isBackground(node: Element, [ , , w, h ]: ViewBox) {
    return node.localName === "rect"
        && parseFloat(node.getAttribute("width") ?? "") >= w * 0.999
        && parseFloat(node.getAttribute("height") ?? "") >= h * 0.999
        && parseColor(getComputedStyle(node).fill).color === "#ffffff";
}

function convertNode(node: SVGElement, conversion: Conversion, opacity: number, isLayer = false) {
    if (IGNORED_ELEMENTS.includes(node.localName)) return;
    const { base, items } = conversion;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return;
    const hasEffect = style.clipPath !== "none" || style.filter !== "none"
        || ![ "normal", "multiply" ].includes(style.mixBlendMode);
    if (hasEffect) throw new UnsupportedError();
    if (!isLayer) opacity *= Number(style.opacity);
    const element = node as SVGGraphicsElement;
    const matrix = base.multiply(toMatrix(element.getScreenCTM()));

    if (node.localName === "g") {
        for (const child of node.children) convertNode(child as SVGElement, conversion, opacity);
        const mask = node.getAttribute("mask");
        if (mask) items.push(...convertEraserMask(mask, matrix, conversion));
        return;
    }
    const hasMarker = style.markerStart !== "none" || style.markerEnd !== "none";
    if (node.hasAttribute("mask") || hasMarker) throw new UnsupportedError();
    if (node.localName === "image") {
        items.push(convertPicture(element, matrix, opacity));
        return;
    }

    const outlines = tracePath(getPathData(node), matrix, conversion.step);
    const blend = !isLayer && style.mixBlendMode === "multiply" ? { multiply: true } : {};
    const fill = node.localName === "line" ? undefined : readPaint(style.fill, element, matrix, conversion);
    const shape = fill && joinOutlines(outlines);
    if (shape) {
        const { alpha, ...paint } = fill;
        items.push({
            ...ITEM_DEFAULTS, brush: "flat", ...shape, ...paint, ...blend,
            opacity: opacity * Number(style.fillOpacity) * alpha,
            ...(style.fillRule === "evenodd" ? { evenodd: true } : {})
        });
    }
    const line = readPaint(style.stroke, element, matrix, conversion);
    const scale = Math.sqrt(Math.abs(matrix.a * matrix.d - matrix.b * matrix.c));
    const size = parseFloat(style.strokeWidth) * scale;
    if (!line || !size) return;
    const { alpha, ...paint } = line;
    for (const { pts, isClosed } of outlines) {
        // A point given twice makes the smoothing of a stroke keep a corner.
        const stroke = pts.flatMap(([ x, y, isCorner ]) =>
            (isCorner ? [ x, y, 1, 0, x, y, 1, 0 ] : [ x, y, 1, 0 ]));
        if (isClosed) stroke.push(...stroke.slice(0, 4));
        if (!stroke.length) continue;
        items.push({
            ...ITEM_DEFAULTS, brush: "ink", pts: stroke, ...paint, ...blend, size,
            opacity: opacity * Number(style.strokeOpacity) * alpha
        });
    }
}

const ITEM_DEFAULTS = { color: "#000000", size: 20, opacity: 1, seed: 1 };

/** The eraser strokes that `exportSvg()` wrote as a mask. Any other mask is unsupported. */
function convertEraserMask(value: string, matrix: DOMMatrix, { svg, step }: Conversion): PaintItem[] {
    const id = /^url\(["']?#(erase\d+)["']?\)$/.exec(value)?.[1];
    const mask = id && svg.querySelector(`mask[id="${id}"]`);
    if (!mask) throw new UnsupportedError();
    const holes: PaintItem[] = [];
    for (const path of mask.querySelectorAll("g > path")) {
        const shape = joinOutlines(tracePath(path.getAttribute("d") ?? "", matrix, step));
        if (shape) holes.push({ ...ITEM_DEFAULTS, brush: "cut", ...shape });
    }
    return holes;
}

function convertPicture(node: SVGGraphicsElement, matrix: DOMMatrix, opacity: number): PaintItem {
    const link = node.getAttribute("href") ?? node.getAttribute("xlink:href") ?? "";
    const src = link.replace(/\s/g, "");
    const isUpright = Math.abs(matrix.b) + Math.abs(matrix.c) < 1e-6 && matrix.a > 0 && matrix.d > 0;
    if (!PICTURE_DATA_URL.test(src) || !isUpright) throw new UnsupportedError();
    const { x, y, width, height } = node.getBBox();
    const corner = new DOMPoint(x, y).matrixTransform(matrix);
    const pts = getPictureCorners(corner.x, corner.y, width * matrix.a, height * matrix.d);
    return { ...ITEM_DEFAULTS, brush: "image", src, opacity, pts };
}

/** Moves an item from the units of the `viewBox` to the page. */
function placeItem(item: PaintItem, scale: number, dx: number, dy: number): PaintItem {
    const place = (v: number, i: number) => roundUnits(v * scale + (i % 2 ? dy : dx));
    const placed = {
        ...item,
        pts: item.pts.map((v, i) => (i % 4 > 1 ? v : place(v, i))),
        opacity: clamp(item.opacity, 0, 1),
        size: item.brush === "ink" ? clamp(item.size * scale, 1, 2000) : item.size
    };
    if (item.grad) placed.grad = item.grad.map(place);
    return placed;
}

let colorProbe: CanvasRenderingContext2D | undefined;

/** Reads any CSS color as `#rrggbb` and an opacity. */
function parseColor(value: string) {
    colorProbe ??= getContext(createCanvas(1, 1));
    colorProbe.fillStyle = "#000000";
    colorProbe.fillStyle = value;
    const color = String(colorProbe.fillStyle);
    if (color.startsWith("#")) return { color, alpha: 1 };
    const [ r, g, b, alpha = 1 ] = (color.match(/[\d.]+/g) ?? []).map(Number);
    const digits = [ r, g, b ].map((v) => Math.round(v).toString(16).padStart(2, "0"));
    return { color: `#${digits.join("")}`, alpha };
}

type Paint = Pick<PaintItem, "color" | "color2" | "grad"> & { alpha: number };

/** The color or the linear gradient of a computed `fill` or `stroke`, if it paints anything. */
function readPaint(
    value: string, node: SVGGraphicsElement, matrix: DOMMatrix, { svg }: Conversion
): Paint | undefined {
    if (value === "none") return undefined;
    const id = /^url\(["']?#([^"')]+)["']?\)/.exec(value)?.[1];
    return id ? readGradient(id, node, matrix, svg) : parseColor(value);
}

function readGradient(id: string, node: SVGGraphicsElement, matrix: DOMMatrix, svg: SVGSVGElement): Paint {
    const chain = getGradientChain(id, svg);
    const getAttribute = (name: string, fallback: string) =>
        chain.find((gradient) => gradient.hasAttribute(name))?.getAttribute(name) ?? fallback;
    const stops = chain.map((gradient) => [ ...gradient.querySelectorAll("stop") ])
        .find((list) => list.length) ?? [];
    if (chain[0]?.localName !== "linearGradient" || stops.length !== 2) throw new UnsupportedError();

    const isRelative = getAttribute("gradientUnits", "") !== "userSpaceOnUse";
    let toItem = matrix;
    if (isRelative) {
        const { x, y, width, height } = node.getBBox();
        toItem = toItem.multiply(new DOMMatrix([ width, 0, 0, height, x, y ]));
    }
    const transform = chain.find((gradient) => gradient.hasAttribute("gradientTransform"))
        ?.gradientTransform.baseVal.consolidate()?.matrix;
    if (transform) toItem = toItem.multiply(toMatrix(transform));
    const { width, height } = svg.viewBox.baseVal;
    const getNumber = (name: string, fallback: string) => {
        const text = getAttribute(name, fallback);
        const number = parseFloat(text);
        if (!text.endsWith("%")) return number;
        return number / 100 * (isRelative ? 1 : name.startsWith("x") ? width : height);
    };
    const [ first, last ] = stops.map(readStop);
    const x1 = getNumber("x1", "0%");
    const y1 = getNumber("y1", "0%");
    const x2 = getNumber("x2", "100%");
    const y2 = getNumber("y2", "0%");
    const grad = [ first.offset, last.offset ].flatMap((u) => {
        const { x, y } = new DOMPoint(x1 + (x2 - x1) * u, y1 + (y2 - y1) * u).matrixTransform(toItem);
        return [ x, y ];
    });
    return { color: first.color, color2: last.color, alpha: 1, grad };
}

/** A gradient and the ones it takes its missing attributes from. */
function getGradientChain(id: string, svg: SVGSVGElement) {
    const chain: SVGGradientElement[] = [];
    for (let next: string | undefined = id; next && chain.length < 5;) {
        const gradient: SVGGradientElement | null = svg.querySelector(`[id="${CSS.escape(next)}"]`);
        if (!gradient) break;
        chain.push(gradient);
        next = (gradient.getAttribute("href") ?? gradient.getAttribute("xlink:href"))?.slice(1);
    }
    return chain;
}

function readStop(stop: Element) {
    const style = getComputedStyle(stop);
    const { color, alpha } = parseColor(style.stopColor);
    if (Number(style.stopOpacity) * alpha < 0.99) throw new UnsupportedError();
    const offset = (stop.getAttribute("offset") ?? "0").trim();
    return { color, offset: parseFloat(offset) / (offset.endsWith("%") ? 100 : 1) };
}

/** The path data of a path or a basic shape. */
function getPathData(node: SVGElement) {
    const get = (name: string) => (node[name as keyof SVGElement] as unknown as SVGAnimatedLength).baseVal.value;
    const drawEllipse = (x: number, y: number, rx: number, ry: number) =>
        `M${x - rx} ${y}A${rx} ${ry} 0 1 1 ${x + rx} ${y}A${rx} ${ry} 0 1 1 ${x - rx} ${y}Z`;
    switch (node.localName) {
        case "path": return node.getAttribute("d") ?? "";
        case "circle": return drawEllipse(get("cx"), get("cy"), get("r"), get("r"));
        case "ellipse": return drawEllipse(get("cx"), get("cy"), get("rx"), get("ry"));
        case "line": return `M${get("x1")} ${get("y1")}L${get("x2")} ${get("y2")}`;
        case "polyline": return `M${node.getAttribute("points") ?? ""}`;
        case "polygon": return `M${node.getAttribute("points") ?? ""}Z`;
        case "rect": {
            const [ x, y, w, h ] = [ "x", "y", "width", "height" ].map(get);
            const rx = Math.min(w / 2, get("rx") || get("ry"));
            const ry = Math.min(h / 2, get("ry") || get("rx"));
            if (!rx || !ry) return `M${x} ${y}h${w}v${h}h${-w}Z`;
            const arc = (dx: number, dy: number) => `a${rx} ${ry} 0 0 1 ${dx} ${dy}`;
            return `M${x + rx} ${y}h${w - 2 * rx}${arc(rx, ry)}v${h - 2 * ry}${arc(-rx, ry)}`
                + `h${2 * rx - w}${arc(-rx, -ry)}v${2 * ry - h}${arc(rx, -ry)}Z`;
        }
        default: throw new UnsupportedError();
    }
}

function joinOutlines(outlines: Outline[]) {
    const usable = outlines.filter(({ pts }) => pts.length > 2);
    if (!usable.length) return undefined;
    const rings: number[] = [];
    const pts: number[] = [];
    for (const outline of usable) {
        rings.push(pts.length / 4);
        for (const [ x, y, isCorner ] of outline.pts) pts.push(x, y, 0.5, isCorner ? 1 : 0);
    }
    return { pts, ...(rings.length > 1 ? { rings } : {}) };
}
