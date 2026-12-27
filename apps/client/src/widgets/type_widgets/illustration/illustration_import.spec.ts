import { describe, expect, it, vi } from "vitest";

import { BLEED, DPI, getPageSize, writeDrawing } from "./illustration_document";
import { addPrintResolution } from "./illustration_export";
import { findFormat, ImportError, placeOnPage, readImport } from "./illustration_import";

describe("importing a file into a drawing", () => {
    it("recognizes a drawing by its content, whatever its name", async () => {
        const content = writeDrawing({ format: "tall", layers: [] });
        const drawing = JSON.parse(content);
        drawing.layers = [ { name: "Sky", items: [ { brush: "ink", pts: [ 0, 0, 1, 0 ] } ] } ];
        const imported = await readImport(new File([ JSON.stringify(drawing) ], "page"));
        expect(imported).toMatchObject({ kind: "drawing", layerCount: 1, format: "tall" });
        expect((await imported.getLayers("tall"))[0].name).toBe("Sky");
    });

    it("says why a file cannot be imported", async () => {
        const getProblem = (content: string, name: string) => readImport(new File([ content ], name))
            .then(() => "none", (e) => (e instanceof ImportError ? e.problem : String(e)));
        const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockRejectedValue(new Error("EncodingError"));
        expect(await getProblem("%PDF-1.7", "a.pdf")).toBe("unknown");
        decode.mockRestore();
        expect(await getProblem(writeDrawing({ format: "tall", layers: [] }), "a.triliumart")).toBe("empty");
        expect(await getProblem("{\"a\":1}", "a.json")).toBe("unknown");
    });

    it("knows a page by its proportions and fits everything else inside it", () => {
        const { w, h } = getPageSize("square");
        expect(findFormat([ [ w, h ] ])?.format).toBe("square");
        expect(findFormat([ [ 1234, 77 ] ])).toBeUndefined();

        const place = placeOnPage(400, 200, undefined, "square");
        expect(place.w / place.h).toBeCloseTo(2);
        expect(place.x + place.w / 2).toBeCloseTo(w / 2, 0);
        expect(place.y + place.h / 2).toBeCloseTo(h / 2, 0);
        expect(place.x).toBeGreaterThanOrEqual(0);
        // A picture cut to the page lands inside the bleed.
        const trimmed = findFormat([ [ w - 2 * BLEED, h - 2 * BLEED ] ]);
        expect(placeOnPage(w - 2 * BLEED, h - 2 * BLEED, trimmed, "square").x).toBeCloseTo(BLEED, 0);
    });
});

describe("addPrintResolution", () => {
    it("adds the resolution after the header, with the checksum that PNG readers verify", async () => {
        const result = new Uint8Array(await addPrintResolution(new Blob([ new Uint8Array(40).fill(7) ])).arrayBuffer());
        const view = new DataView(result.buffer);
        expect(result).toHaveLength(61);
        expect(String.fromCharCode(...result.slice(37, 41))).toBe("pHYs");
        expect(view.getUint32(41)).toBe(Math.round(DPI / 0.0254));
        // The checksum of the chunk at 11811 pixels a meter, as computed by zlib.
        expect(view.getUint32(50)).toBe(CRC);
    });
});

const CRC = 0x78a53f76;
