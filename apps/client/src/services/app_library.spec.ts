import { afterEach, describe, expect, it, vi } from "vitest";

import { downloadLibraryApp, loadLibraryApps, parseLibraryIndex } from "./app_library";

const APP = {
    id: "glucose-tracker", name: "Glucose Tracker", description: "Logs readings.", category: "utilities", author: "ann",
    contact: null, scripts: "frontend", reviewed: true, icon: "bx bx-droplet",
    file: "apps/glucose-tracker/app.zip"
};

describe("the app library", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("keeps complete apps and distrusts unknown values", () => {
        expect(parseLibraryIndex({ apps: [
            APP,
            { ...APP, id: "../evil" },
            { ...APP, id: 7 },
            { ...APP, name: undefined },
            { ...APP, description: undefined },
            { ...APP, author: undefined },
            null,
            { ...APP, id: "plain", scripts: "none", contact: "ann@example.org" },
            { ...APP, id: "other", category: "games", scripts: "new-kind", reviewed: "yes", icon: "x\" onclick", contact: 5, file: "https://evil.example/a.zip" }
        ] })).toEqual([
            APP,
            { ...APP, id: "plain", scripts: "none", contact: "ann@example.org", file: "apps/plain/app.zip" },
            { ...APP, id: "other", category: "misc", scripts: "backend", reviewed: false, icon: null, file: "apps/other/app.zip" }
        ]);
        expect(() => parseLibraryIndex({})).toThrow();
        expect(() => parseLibraryIndex(null)).toThrow();
    });

    it("reads the list and the zip from the website, and reports failures", async () => {
        const fetchMock = vi.fn(async (url: URL, _init?: RequestInit) => new Response(
            url.pathname.endsWith("index.json") ? JSON.stringify({ apps: [ APP ] }) : "zip"));
        vi.stubGlobal("fetch", fetchMock);

        const [ app ] = await loadLibraryApps();
        const file = await downloadLibraryApp(app);
        expect(file.name).toBe("glucose-tracker.zip");
        expect(await file.text()).toBe("zip");
        expect(fetchMock.mock.calls.map(([ url ]) => url.pathname)).toEqual([
            "/triliumplus-library/index.json", "/triliumplus-library/apps/glucose-tracker/app.zip"
        ]);
        // Neither may come from the cache of the browser without asking the website for a newer one.
        expect(fetchMock.mock.calls.map(([ , init ]) => init?.cache)).toEqual([ "no-cache", "no-cache" ]);

        vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
        await expect(loadLibraryApps()).rejects.toThrow("404");
    });
});
