import { describe, expect, it } from "vitest";

import { tracePath } from "./svg_path";

const IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const trace = (d: string, matrix = IDENTITY) => tracePath(d, matrix, 5)
    .map(({ pts, isClosed }) => ({ isClosed, pts: pts.map(([ x, y ]) => [ Math.round(x), Math.round(y) ]) }));

describe("tracePath", () => {
    it("follows lines in every notation that apps shorten path data to", () => {
        const square = [ { isClosed: true, pts: [ [ 0, 0 ], [ 10, 0 ], [ 10, 10 ], [ 0, 10 ] ] } ];
        for (const d of [ "M0 0L10 0L10 10L0 10Z", "M0,0h10v10h-10z", "m0 0 10 0 0 10-10 0z", "M0 0H10V10H0Z" ]) {
            expect(trace(d), d).toEqual(square);
        }
        expect(trace("M0 0L1 1M5 5L6 6")).toHaveLength(2);
        expect(trace("M1 2L3 4", { a: 2, b: 0, c: 0, d: 3, e: 10, f: 20 })[0].pts).toEqual([ [ 12, 26 ], [ 16, 32 ] ]);
    });

    it("bends curves and arcs, with the flags of an arc run together", () => {
        const [ arc ] = tracePath("M0 0a50 50 0 01100 0", IDENTITY, 5);
        const [ endX, endY ] = arc.pts[arc.pts.length - 1];
        expect([ endX, endY ].map(Math.round)).toEqual([ 100, 0 ]);
        for (const [ x, y ] of arc.pts) expect(Math.hypot(x - 50, y)).toBeCloseTo(50, 0);

        const [ curve ] = tracePath("M0 0Q50 100 100 0T200 0", IDENTITY, 5);
        const ys = curve.pts.map(([ , y ]) => y);
        expect(Math.max(...ys)).toBeCloseTo(50, 0);
        expect(Math.min(...ys)).toBeCloseTo(-50, 0);
    });

    it("stops at the first mistake and keeps what came before it", () => {
        expect(trace("M0 0L10 0L5")).toEqual([ { isClosed: false, pts: [ [ 0, 0 ], [ 10, 0 ] ] } ]);
        expect(trace("nonsense")).toEqual([]);
    });
});
