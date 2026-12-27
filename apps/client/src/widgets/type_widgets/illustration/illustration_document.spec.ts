import { describe, expect, it } from "vitest";

import { createLayer, NotADrawingError, readDrawing, writeDrawing } from "./illustration_document";
import { parseSettings } from "./illustration_settings";

const STROKE = { brush: "ink", pts: [ 0, 0, 0.5, 0, 10, 10, 0.5, 0 ], color: "#c8553d", size: 20, opacity: 0.5, seed: 7 };

describe("drawing content", () => {
    it("comes back as it was written, apart from the ids of the layers", () => {
        const layer = { ...createLayer("Sky", [ { ...STROKE, brush: "ink" } ]), blend: "multiply" as const, opacity: 0.4 };
        const { drawing, version } = readDrawing(writeDrawing({ format: "tall", layers: [ layer ] }));
        expect(version).toBe(1);
        expect(drawing).toEqual({ format: "tall", layers: [ { ...layer, id: expect.any(String) } ] });
    });

    it("keeps only items and values that are valid", () => {
        const picture = { ...STROKE, brush: "image", pts: Array(16).fill(1) };
        const read = (items: unknown[]) => readDrawing(JSON.stringify({ format: "square", layers: [ { items } ] }))
            .drawing.layers[0].items;
        expect(read([
            null, { ...STROKE, brush: "laser" }, { ...STROKE, pts: [ 1, 2, 3 ] }, { ...STROKE, pts: [ 0, 0, null, 0 ] },
            picture, { ...picture, src: "https://example.com/a.png" }, { ...picture, src: "data:image/svg+xml;base64,AA==" }
        ])).toEqual([]);

        const [ stored, embedded, stroke ] = read([
            { ...picture, src: "api/attachments/abc/image/a.png" },
            { ...picture, src: "data:image/png;base64,AAAA" },
            { ...STROKE, color: "red\"/><script>", size: 1e9, opacity: -1, rings: [ 0, 5 ], grad: [ 1 ] }
        ]);
        expect([ stored.src, embedded.src ]).toEqual([ "api/attachments/abc/image/a.png", "data:image/png;base64,AAAA" ]);
        expect(stroke).toEqual({ brush: "ink", pts: STROKE.pts, color: "#000000", size: 2000, opacity: 0, seed: 7 });
    });

    it("rejects what is not a drawing, and reports the version of a newer one", () => {
        for (const content of [ "", "null", "[]", "{}", `{"format":"square"}`, `{"format":"round","layers":[]}` ]) {
            expect(() => readDrawing(content), content).toThrow(NotADrawingError);
        }
        expect(readDrawing(`{"version":9,"format":"square","layers":[]}`).version).toBe(9);
    });
});

describe("illustration settings", () => {
    it("falls back to the default for each value that is missing or wrong", () => {
        const defaults = parseSettings(undefined);
        expect(defaults).toMatchObject({ pressure: "normal", palmGuard: "normal", fingerDrawing: false });
        expect(parseSettings("not json")).toEqual(defaults);
        expect(parseSettings(JSON.stringify({
            palmGuard: "forever", color: "red", steadiness: "a lot", sizes: { ink: -5 }, pressure: "light"
        }))).toEqual({ ...defaults, pressure: "light", sizes: { ...defaults.sizes, ink: expect.any(Number) } });
    });
});
