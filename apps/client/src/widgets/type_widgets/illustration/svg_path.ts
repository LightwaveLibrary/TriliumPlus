import { clamp } from "./illustration_document";

type Vector = [ number, number ];
/** A point of an outline, and whether the outline has a sharp corner there. */
export type OutlinePoint = [ x: number, y: number, isCorner: boolean ];
export interface Outline {
    pts: OutlinePoint[];
    isClosed: boolean;
}

/** The numbers that each command of path data takes. */
const ARGUMENT_COUNTS: Partial<Record<string, number>> = {
    M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0
};

/**
 * Follows SVG path data and returns its outlines after `matrix`. Curves get points at least every
 * `step`, and more where they bend, and the ends of straight lines count as corners.
 */
export function tracePath(
    d: string, matrix: Pick<DOMMatrix, "a" | "b" | "c" | "d" | "e" | "f">, step: number
): Outline[] {
    const tokens: string[] = d.match(/[a-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
    const pen = new OutlinePen(step, ([ x, y ]) => [
        matrix.a * x + matrix.c * y + matrix.e, matrix.b * x + matrix.d * y + matrix.f
    ]);
    let control: Vector | undefined;
    let previous = "";
    let command = "";

    for (let i = 0; i < tokens.length;) {
        const isCommand = /[a-z]/i.test(tokens[i]);
        if (isCommand) command = tokens[i++];
        else if (command === "M") command = "L";
        else if (command === "m") command = "l";
        const type = command.toUpperCase();
        const count = ARGUMENT_COUNTS[type];
        if (count === undefined || (count === 0 && !isCommand)) break;
        if (type === "A") splitArcFlags(tokens, i);
        const args = tokens.slice(i, i + count).map(Number);
        i += count;
        if (args.length < count || args.some(Number.isNaN)) break;

        const { at } = pen;
        const isRelative = command !== type;
        const getPoint = (k: number): Vector => (isRelative
            ? [ at[0] + args[k], at[1] + args[k + 1] ] : [ args[k], args[k + 1] ]);
        /** The control point of a curve that continues the one before it smoothly. */
        const mirror = (types: string): Vector => (control && types.includes(previous)
            ? [ 2 * at[0] - control[0], 2 * at[1] - control[1] ] : at);
        let nextControl: Vector | undefined;
        switch (type) {
            case "M": pen.moveTo(getPoint(0)); break;
            case "L": pen.lineTo(getPoint(0)); break;
            case "H": pen.lineTo([ isRelative ? at[0] + args[0] : args[0], at[1] ]); break;
            case "V": pen.lineTo([ at[0], isRelative ? at[1] + args[0] : args[0] ]); break;
            case "C":
                nextControl = getPoint(2);
                pen.curveTo(getPoint(0), nextControl, getPoint(4));
                break;
            case "S":
                nextControl = getPoint(0);
                pen.curveTo(mirror("CS"), nextControl, getPoint(2));
                break;
            case "Q":
            case "T": {
                const middle = type === "Q" ? getPoint(0) : mirror("QT");
                const end = getPoint(type === "Q" ? 2 : 0);
                const towards = ([ x, y ]: Vector): Vector => [
                    x + (2 / 3) * (middle[0] - x), y + (2 / 3) * (middle[1] - y)
                ];
                pen.curveTo(towards(at), towards(end), end);
                nextControl = middle;
                break;
            }
            case "A": {
                const end = getPoint(5);
                const curves = convertArc(at, args, end);
                for (const curve of curves) pen.curveTo(...curve);
                if (!curves.length) pen.lineTo(end);
                break;
            }
            case "Z": pen.close(); break;
        }
        control = nextControl;
        previous = type;
    }
    return pen.finish();
}

/** The two flags of an arc can be written without a space after them. */
function splitArcFlags(tokens: string[], start: number) {
    for (const k of [ start + 3, start + 4 ]) {
        const token = tokens[k];
        if (token && token.length > 1 && /^[01]/.test(token)) {
            tokens.splice(k, 1, token[0], token.slice(1));
        }
    }
}

const subtract = ([ ax, ay ]: Vector, [ bx, by ]: Vector): Vector => [ ax - bx, ay - by ];
const getLength = ([ x, y ]: Vector) => Math.hypot(x, y);
/** Whether two directions differ enough for a corner. */
const turns = (a: Vector, b: Vector) =>
    a[0] * b[0] + a[1] * b[1] < 0.96 * getLength(a) * getLength(b);
/** A distance that counts as none. */
const NO_DISTANCE = 1e-6;

/** Collects outlines from the lines and curves drawn with it. */
class OutlinePen {

    /** The position, before the matrix. */
    at: Vector = [ 0, 0 ];
    private start: Vector = [ 0, 0 ];
    private readonly outlines: Outline[] = [];
    private outline: Outline | undefined;
    /** How the outline leaves its first point, and how it arrived at its last one. */
    private first: { direction: Vector, isStraight: boolean } | undefined;
    private last: { direction: Vector, isStraight: boolean } | undefined;

    constructor(private readonly step: number, private readonly map: (point: Vector) => Vector) {}

    moveTo(point: Vector) {
        this.at = this.start = point;
        this.outline = undefined;
    }

    lineTo(point: Vector) {
        const from = this.map(this.at);
        const to = this.map(point);
        const direction = subtract(to, from);
        if (getLength(direction) > NO_DISTANCE) this.add([ to ], direction, direction, true);
        this.at = point;
    }

    curveTo(control1: Vector, control2: Vector, end: Vector) {
        const [ a, b, c, e ] = [ this.at, control1, control2, end ].map(this.map);
        const length = getLength(subtract(b, a)) + getLength(subtract(c, b)) + getLength(subtract(e, c));
        if (length >= NO_DISTANCE) {
            // A control point on an end gives no direction, so the next one does.
            const leave = (p: Vector, others: Vector[]) =>
                subtract(others.find((q) => getLength(subtract(q, p)) > NO_DISTANCE) ?? p, p);
            const from = leave(a, [ b, c, e ]);
            const back = leave(e, [ c, b, a ]);
            const to: Vector = [ -back[0], -back[1] ];
            const middle = subtract(c, b);
            const bend = getAngle(from, middle) + getAngle(middle, to);
            const steps = clamp(Math.ceil(Math.max(length / this.step, bend / 0.4)), 1, 60);
            const points = Array.from({ length: steps }, (_, k): Vector => {
                const u = (k + 1) / steps;
                const v = 1 - u;
                const mix = (n: 0 | 1) => v * v * v * a[n] + 3 * v * v * u * b[n]
                    + 3 * v * u * u * c[n] + u * u * u * e[n];
                return [ mix(0), mix(1) ];
            });
            this.add(points, from, to, false);
        }
        this.at = end;
    }

    close() {
        this.lineTo(this.start);
        const { outline, first, last } = this;
        if (outline && first && last && outline.pts.length > 1) {
            outline.isClosed = true;
            const [ x, y ] = outline.pts.pop() ?? outline.pts[0];
            const isCorner = first.isStraight || last.isStraight || turns(last.direction, first.direction);
            outline.pts[0] = [ x, y, isCorner ];
        }
        this.outline = undefined;
    }

    finish() {
        for (const { pts } of this.outlines) {
            // An open outline that ends where it started has that point twice.
            const [ x, y ] = pts[0];
            const end = pts[pts.length - 1];
            if (pts.length > 3 && Math.hypot(x - end[0], y - end[1]) < 1e-3) pts.pop();
        }
        return this.outlines;
    }

    /** Adds `points` after the position, given the directions at both ends. */
    private add(points: Vector[], from: Vector, to: Vector, isStraight: boolean) {
        if (!this.outline) {
            this.outline = { pts: [ [ ...this.map(this.at), true ] ], isClosed: false };
            this.outlines.push(this.outline);
            this.first = { direction: from, isStraight };
            this.last = undefined;
        }
        const { pts } = this.outline;
        const joint = pts[pts.length - 1];
        joint[2] = isStraight || !this.last || this.last.isStraight || turns(this.last.direction, from);
        for (const [ x, y ] of points) pts.push([ x, y, false ]);
        pts[pts.length - 1][2] = true;
        this.last = { direction: to, isStraight };
    }

}

function getAngle([ ax, ay ]: Vector, [ bx, by ]: Vector) {
    return Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
}

/**
 * An SVG arc as cubic curves, following the implementation notes of the SVG specification. An arc
 * that is a straight line gives none.
 */
function convertArc(
    [ x1, y1 ]: Vector, args: number[], [ x2, y2 ]: Vector
): [ Vector, Vector, Vector ][] {
    const [ , , rotation, isLarge, isSweep ] = args;
    let rx = Math.abs(args[0]);
    let ry = Math.abs(args[1]);
    if (!rx || !ry || (x1 === x2 && y1 === y2)) return [];
    const phi = rotation * Math.PI / 180;
    const cos = Math.cos(phi);
    const sin = Math.sin(phi);
    const px = (cos * (x1 - x2) + sin * (y1 - y2)) / 2;
    const py = (cos * (y1 - y2) - sin * (x1 - x2)) / 2;
    const grow = Math.sqrt(Math.max(1, (px / rx) ** 2 + (py / ry) ** 2));
    rx *= grow;
    ry *= grow;
    const under = rx * rx * py * py + ry * ry * px * px;
    const q = (isLarge === isSweep ? -1 : 1)
        * Math.sqrt(Math.max(0, (rx * rx * ry * ry - under) / under));
    const cx = q * rx * py / ry;
    const cy = -q * ry * px / rx;
    const start = Math.atan2((py - cy) / ry, (px - cx) / rx);
    let turn = Math.atan2((-py - cy) / ry, (-px - cx) / rx) - start;
    if (isSweep && turn < 0) turn += 2 * Math.PI;
    if (!isSweep && turn > 0) turn -= 2 * Math.PI;
    const place = (u: number, v: number): Vector => [
        (x1 + x2) / 2 + cos * (cx + rx * u) - sin * (cy + ry * v),
        (y1 + y2) / 2 + sin * (cx + rx * u) + cos * (cy + ry * v)
    ];
    const count = Math.ceil(Math.abs(turn) / (Math.PI / 2) - 1e-9);
    const step = turn / count;
    const k = (4 / 3) * Math.tan(step / 4);
    return Array.from({ length: count }, (_, n) => {
        const a = start + n * step;
        const b = a + step;
        return [
            place(Math.cos(a) - k * Math.sin(a), Math.sin(a) + k * Math.cos(a)),
            place(Math.cos(b) + k * Math.sin(b), Math.sin(b) - k * Math.cos(b)),
            n === count - 1 ? [ x2, y2 ] : place(Math.cos(b), Math.sin(b))
        ];
    });
}
