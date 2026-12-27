import { describe, expect, it } from "vitest";

import { openContent } from "./Illustration";

describe("openContent", () => {
    it("starts a new note with layers to draw on, and keeps unknown content from being overwritten", () => {
        const blank = openContent("");
        expect(blank.problem).toBeUndefined();
        expect(blank.drawing).toMatchObject({ format: "square", layers: [ { items: [] }, { items: [] } ] });

        expect(openContent("{\"format\":\"tall\",\"layers\":[]}")).toMatchObject({
            problem: undefined, drawing: { format: "tall", layers: [ {}, {} ] }
        });
        expect(openContent("something else").problem).toBe("unreadable");
        expect(openContent("{\"version\":2,\"format\":\"square\",\"layers\":[]}").problem).toBe("newer");
    });
});
