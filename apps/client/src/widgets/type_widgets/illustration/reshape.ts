import type { PaintItem } from "./illustration_document";
import { getItemBox, getRings, isShape, smoothstep } from "./paint_geometry";

/** The most handles one outline gets, so that they do not cover it. */
const MAX_ANCHORS = 16;

/** Picks the few points that carry the shape of `item`, as indexes of points. */
export function findAnchors(item: PaintItem): number[] {
    if (item.brush === "image") return [ 0, 1, 2, 3 ];
    return getRings(item).flatMap(({ start, count }) => {
        const pts = item.pts.slice(start * 4, (start + count) * 4);
        return findRingAnchors(pts, isShape(item), item).map((index) => index + start);
    });
}

/** Simplifies one outline or line as Douglas and Peucker do, more until few points are left. */
function findRingAnchors(pts: number[], isClosed: boolean, item: PaintItem) {
    const n = pts.length / 4;
    if (n < 3) return Array.from({ length: n }, (_, i) => i);
    const box = getItemBox(item);
    const span = Math.hypot(box.x1 - box.x0, box.y1 - box.y0);
    const reduce = (from: number, to: number, tolerance: number, keep: Set<number>) => {
        const getX = (i: number) => pts[(i % n) * 4];
        const getY = (i: number) => pts[(i % n) * 4 + 1];
        const dx = getX(to) - getX(from);
        const dy = getY(to) - getY(from);
        const length = Math.hypot(dx, dy);
        let worst = tolerance;
        let farthest = -1;
        for (let i = from + 1; i < to; i++) {
            const ex = getX(i) - getX(from);
            const ey = getY(i) - getY(from);
            const d = length < 1 ? Math.hypot(ex, ey) : Math.abs(ex * dy - ey * dx) / length;
            if (d > worst) {
                worst = d;
                farthest = i;
            }
        }
        if (farthest < 0) return;
        keep.add(farthest);
        reduce(from, farthest, tolerance, keep);
        reduce(farthest, to, tolerance, keep);
    };
    for (let tolerance = Math.max(5, span * 0.015); ; tolerance *= 1.5) {
        const keep = new Set(isClosed ? [ 0 ] : [ 0, n - 1 ]);
        reduce(0, isClosed ? n : n - 1, tolerance, keep);
        if (keep.size <= MAX_ANCHORS) return [ ...keep ].sort((a, b) => a - b);
    }
}

/**
 * Moves the point of `anchors[index]` by `dx` and `dy`. The points up to the neighboring anchors
 * follow smoothly. A picture is resized instead.
 */
export function dragAnchor(
    item: PaintItem, anchors: number[], index: number, dx: number, dy: number
): PaintItem {
    if (item.brush === "image") return resizePicture(item, index, dx, dy);
    const pts = item.pts.slice();
    const here = anchors[index];
    const ring = getRings(item).findLast(({ start }) => start <= here);
    if (!ring) return item;
    const { start, count: n } = ring;
    const first = anchors.findIndex((i) => i >= start);
    const last = anchors.findLastIndex((i) => i < start + n);
    const move = (i: number, weight: number) => {
        const k = (start + (((i - start) % n) + n) % n) * 4;
        pts[k] += dx * weight;
        pts[k + 1] += dy * weight;
    };
    move(here, 1);
    for (const side of [ -1, 1 ]) {
        let there = anchors[index + side];
        if (index + side < first || index + side > last) {
            if (!isShape(item)) continue;
            there = side < 0 ? anchors[last] - n : anchors[first] + n;
        }
        const count = Math.abs(there - here);
        for (let i = 1; i < count; i++) move(here + side * i, 1 - smoothstep(0, 1, i / count));
    }
    return { ...item, pts };
}

export function moveItem(item: PaintItem, dx: number, dy: number): PaintItem {
    const moved = { ...item, pts: item.pts.map((v, i) => (i % 4 > 1 ? v : v + (i % 4 ? dy : dx))) };
    if (item.grad) moved.grad = item.grad.map((v, i) => v + (i % 2 ? dy : dx));
    return moved;
}

/** The outline of a picture. */
export function getPictureCorners(x: number, y: number, w: number, h: number) {
    const corners = [ [ x, y ], [ x + w, y ], [ x + w, y + h ], [ x, y + h ] ];
    return corners.flatMap(([ cx, cy ]) => [ cx, cy, 0.5, 1 ]);
}

/** The smallest side a picture can be resized to, in document units. */
const MIN_PICTURE_SIDE = 30;

/** Moves a corner of a picture, which keeps its proportions and the opposite corner. */
function resizePicture(item: PaintItem, corner: number, dx: number, dy: number): PaintItem {
    const { pts } = item;
    const far = ((corner + 2) % 4) * 4;
    const w = pts[corner * 4] - pts[far];
    const h = pts[corner * 4 + 1] - pts[far + 1];
    const scale = Math.max(
        MIN_PICTURE_SIDE / Math.min(Math.abs(w), Math.abs(h)),
        1 + (dx * w + dy * h) / (w * w + h * h)
    );
    return {
        ...item,
        pts: pts.map((v, i) => (i % 4 > 1 ? v : pts[far + i % 4] + (v - pts[far + i % 4]) * scale))
    };
}
