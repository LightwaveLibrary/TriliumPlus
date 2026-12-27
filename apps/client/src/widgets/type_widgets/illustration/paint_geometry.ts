import { type BlendMode, clamp, DPI, type PaintItem, type PaintKind } from "./illustration_document";

export interface BrushStyle {
    /** The smallest, the largest and the default size, for the brushes that have one. */
    size?: [ min: number, max: number, initial: number ];
    opacity: number;
    blend: BlendMode | "destination-out";
    /** The texture of the paper that takes paint away. */
    grain?: "paper" | "pigment" | "chalk";
    /** How much of the paint leaves the middle of a stroke for its edge. */
    pool?: number;
    /** Whether the paint has lighter and darker blotches. */
    hasTone?: boolean;
}

export const BRUSHES: Record<PaintKind, BrushStyle> = {
    pencil: { size: [ 4, 90, 15 ], opacity: 1, blend: "source-over", grain: "paper" },
    watercolor: {
        size: [ 30, 700, 210 ], opacity: 0.72, blend: "multiply", grain: "pigment", pool: 0.45
    },
    gouache: {
        size: [ 16, 500, 110 ], opacity: 1, blend: "source-over", grain: "chalk", hasTone: true
    },
    ink: { size: [ 3, 140, 20 ], opacity: 1, blend: "source-over" },
    eraser: { size: [ 10, 700, 90 ], opacity: 1, blend: "destination-out" },
    flat: { opacity: 1, blend: "source-over" },
    wash: { opacity: 0.72, blend: "multiply", grain: "pigment", pool: 0.45 },
    cut: { opacity: 1, blend: "destination-out" },
    image: { opacity: 1, blend: "source-over" }
};

export interface Box {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

/** A size in document units as millimeters on paper. */
export function toMillimeters(size: number) {
    return size / DPI * 25.4;
}

/** Whether the points of `item` are an outline and not the path of a brush. */
export function isShape({ brush }: PaintItem) {
    return brush === "flat" || brush === "wash" || brush === "cut" || brush === "image";
}

export function getBlend(item: PaintItem) {
    return item.multiply ? "multiply" : BRUSHES[item.brush].blend;
}

export function smoothstep(low: number, high: number, value: number) {
    const t = clamp((value - low) / (high - low), 0, 1);
    return t * t * (3 - 2 * t);
}

/** The radius of a stroke at pressure `p` and tilt `t`, both from 0 to 1. */
export function getRadius(brush: PaintKind, size: number, p: number, t: number) {
    const r = size / 2;
    switch (brush) {
        case "pencil": return r * (0.5 + 0.5 * p) * (1 + 4 * t);
        case "watercolor": return r * (0.35 + 0.65 * p);
        case "gouache": return r * (0.5 + 0.5 * p);
        case "eraser": return r * (0.6 + 0.4 * p);
        default: return Math.max(0.6, r * (0.08 + 0.92 * p));
    }
}

/** `box` grown to hold a circle. */
export function growBox(box: Box | undefined, x: number, y: number, r = 0): Box {
    if (!box) return { x0: x - r, y0: y - r, x1: x + r, y1: y + r };
    return {
        x0: Math.min(box.x0, x - r), y0: Math.min(box.y0, y - r),
        x1: Math.max(box.x1, x + r), y1: Math.max(box.y1, y + r)
    };
}

const itemBoxes = new WeakMap<PaintItem, Box>();

/** The area that the paint of `item` can touch. */
export function getItemBox(item: PaintItem): Box {
    let box = itemBoxes.get(item);
    if (box) return box;
    const { brush, pts, size } = item;
    for (let i = 0; i < pts.length; i += 4) {
        const r = isShape(item) ? 0 : getRadius(brush, size, pts[i + 2], pts[i + 3]) * 1.2;
        box = growBox(box, pts[i], pts[i + 1], r + 4);
    }
    box ??= { x0: 0, y0: 0, x1: 0, y1: 0 };
    itemBoxes.set(item, box);
    return box;
}

type Point = [ x: number, y: number, p: number, t: number ];

/** Walks a smoothed path through the points it is given and reports a stamp at regular distances. */
export class Walker {

    private left = 0;
    private angle = 0;
    private hasEmitted = false;
    private first?: Point;
    private previous?: Point;
    private middle?: Point;

    constructor(
        private readonly getSpacing: (p: number, t: number) => number,
        private readonly emit: (x: number, y: number, p: number, t: number, angle: number) => void
    ) {}

    push(x: number, y: number, p: number, t: number) {
        const point: Point = [ x, y, p, t ];
        if (!this.previous || !this.middle) {
            this.first = this.previous = this.middle = point;
            return;
        }
        const middle = mixPoints(point, this.previous);
        this.walkCurve(this.middle, this.previous, middle);
        this.middle = middle;
        this.previous = point;
    }

    end() {
        if (!this.previous || !this.middle || !this.first) return;
        if (!this.hasEmitted) this.emit(...this.first, 0);
        this.walkCurve(this.middle, this.previous, this.previous);
    }

    private walkCurve(a: Point, c: Point, b: Point) {
        const length = Math.hypot(c[0] - a[0], c[1] - a[1]) + Math.hypot(b[0] - c[0], b[1] - c[1]);
        if (length < 0.01) return;
        const steps = Math.ceil(length / Math.max(0.5, this.getSpacing(a[2], a[3]) / 3));
        let [ px, py ] = a;
        for (let i = 1; i <= steps; i++) {
            const u = i / steps;
            const v = 1 - u;
            const at = (k: number) => v * v * a[k] + 2 * u * v * c[k] + u * u * b[k];
            const x = at(0);
            const y = at(1);
            this.left -= Math.hypot(x - px, y - py);
            if (this.left <= 0) {
                this.angle = Math.atan2(y - py, x - px);
                const p = at(2);
                const t = at(3);
                this.emit(x, y, p, t, this.angle);
                this.hasEmitted = true;
                this.left = this.getSpacing(p, t);
            }
            px = x;
            py = y;
        }
    }

}

function mixPoints(a: Point, b: Point): Point {
    return [ (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, (a[3] + b[3]) / 2 ];
}

/** Feeds the points of a stroke to `walker`. */
export function walkItem(item: PaintItem, walker: Pick<Walker, "push" | "end">) {
    const { pts } = item;
    for (let i = 0; i < pts.length; i += 4) walker.push(pts[i], pts[i + 1], pts[i + 2], pts[i + 3]);
    walker.end();
}

/** The outlines of a shape, as the index of the first point and the number of points of each. */
export function getRings({ rings = [ 0 ], pts }: PaintItem) {
    return rings.map((start, i) => ({ start, count: (rings[i + 1] ?? pts.length / 4) - start }));
}

/** The points of each outline of a shape. */
export function splitRings(item: PaintItem) {
    return getRings(item).map(({ start, count }) => item.pts.slice(start * 4, (start + count) * 4));
}

/** A cubic Bézier curve: its start, its two control points and its end. */
export type Curve = [ number, number, number, number, number, number, number, number ];

/** The smooth closed outline through `pts`, which stays sharp at corners. */
export function getOutlineCurves(pts: number[]): Curve[] {
    const n = pts.length / 4;
    const at = (i: number) => {
        const k = ((i + n) % n) * 4;
        return [ pts[k], pts[k + 1] ];
    };
    const getTangent = (i: number) => {
        const [ ax, ay ] = at(i - 1);
        const [ bx, by ] = at(i);
        const [ cx, cy ] = at(i + 1);
        const [ ux, uy, vx, vy ] = [ bx - ax, by - ay, cx - bx, cy - by ];
        const cos = (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1);
        const isCorner = cos < 0.35 || pts[((i + n) % n) * 4 + 3] === 1;
        return isCorner ? [ 0, 0 ] : [ (cx - ax) / 6, (cy - ay) / 6 ];
    };
    return Array.from({ length: n }, (_, i) => {
        const [ ax, ay ] = at(i);
        const [ bx, by ] = at(i + 1);
        const reach = Math.hypot(bx - ax, by - ay) * 0.4;
        const [ start, end ] = [ getTangent(i), getTangent(i + 1) ].map(([ x, y ]) => {
            const q = Math.min(1, reach / (Math.hypot(x, y) || 1));
            return [ x * q, y * q ];
        });
        return [ ax, ay, ax + start[0], ay + start[1], bx - end[0], by - end[1], bx, by ];
    });
}
