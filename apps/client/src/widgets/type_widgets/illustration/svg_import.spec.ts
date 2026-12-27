// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { parseSvg } from "./svg_import";

describe("parseSvg", () => {
    it("keeps what a drawing is made of and drops what runs code or loads from another site", () => {
        const root = parseSvg(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"
            viewBox="0 0 630 630" onload="alert(1)">
            <script>alert(1)</script>
            <linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient>
            <g inkscape:label="Sky"><path d="M0 0L1 1" fill="url(#g)"/></g>
            <image href="https://example.com/a.png" width="5" height="5"/>
            <rect fill="url(https://example.com/b.svg#c)" width="5" height="5"/>
        </svg>`);
        expect(root.getAttribute("viewBox")).toBe("0 0 630 630");
        expect(root.querySelector("g")?.getAttribute("data-name")).toBe("Sky");
        expect(root.querySelector("path")?.getAttribute("fill")).toBe("url(#g)");
        expect(root.outerHTML).toContain("linearGradient");
        expect(root.outerHTML).not.toMatch(/alert|example\.com|onload/);
    });
});
