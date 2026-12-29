import { type ComponentChildren, isValidElement } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import dialog from "../../../services/dialog";
import importService from "../../../services/import";
import options from "../../../services/options";
import toast from "../../../services/toast";
import { renderInto } from "../../../test/render";
import provider from "./app_library";

vi.mock("../../../services/i18n.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../services/i18n.js")>()),
    t: (key: string) => key
}));

const app = (id: string, more: object) => ({
    id, name: id, description: `About ${id}`, author: "ann", category: "utilities", scripts: "frontend", reviewed: true, ...more
});
const APPS = [ app("tracker", {}), app("plain", { category: "misc", scripts: "none" }), app("server", { category: "themes", scripts: "backend", reviewed: false }) ];

describe("importing from the App Library", () => {
    const closeDialog = vi.fn();
    let upload: ReturnType<typeof vi.spyOn>;
    let confirm: ReturnType<typeof vi.spyOn>;
    let online: boolean;
    let zipStatus: number;
    let container: HTMLElement;

    beforeEach(() => {
        online = true;
        zipStatus = 200;
        closeDialog.mockClear();
        upload = vi.spyOn(importService, "uploadFiles").mockResolvedValue(undefined);
        confirm = vi.spyOn(dialog, "confirm").mockResolvedValue(true);
        vi.stubGlobal("fetch", async (url: URL) => {
            if (!online) throw new Error("offline");
            return url.pathname.endsWith("index.json")
                ? new Response(JSON.stringify({ apps: APPS }))
                : new Response("zip", { status: zipStatus });
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("imports the picked app only after the risk is accepted", async () => {
        await mount();
        expect(importButton().disabled).toBe(true);
        await pick("tracker");

        confirm.mockResolvedValueOnce(false);
        await pressImport();
        expect(warning()).toContain("app_library.risk_frontend");
        expect(warning()).not.toContain("app_library.risk_not_reviewed");
        expect(closeDialog).not.toHaveBeenCalled();
        expect(upload).not.toHaveBeenCalled();

        await pressImport();
        expect(closeDialog).toHaveBeenCalledOnce();
        const [ type, parentNoteId, files, uploadOptions ] = upload.mock.lastCall ?? [];
        expect([ type, parentNoteId, files[0].name ]).toEqual([ "notes", "parent", "tracker.zip" ]);
        expect(uploadOptions).toEqual({ safeImport: "false", shrinkImages: "false" });
    });

    it("keeps Safe import on for an app listed without scripts", async () => {
        await mount();
        await pick("plain");
        await pressImport();
        expect(warning()).toContain("app_library.risk_none");
        expect(upload.mock.lastCall?.[3]).toMatchObject({ safeImport: "true" });
    });

    it("says when an app is not reviewed or needs scripts that are off", async () => {
        const isOn = vi.spyOn(options, "is").mockReturnValue(false);
        await mount();
        await pick("server");
        await pressImport();
        expect(warning()).toContain("app_library.risk_backend");
        expect(warning()).toContain("app_library.risk_not_reviewed");
        expect(warning()).toContain("app_library.backend_scripts_off");

        isOn.mockReturnValue(true);
        expect(warning()).not.toContain("app_library.backend_scripts_off");
    });

    it("searches the apps, and drops a selection that is no longer listed", async () => {
        await mount();
        await pick("tracker");
        await search("ann PLAIN");
        expect(names()).toEqual([ "plain" ]);
        expect(importButton().disabled).toBe(true);
        await search("nothing like this");
        expect(container.textContent).toContain("app_library.no_apps");
    });

    it("groups the apps by category, and can show one category", async () => {
        await mount();
        expect(headings()).toEqual([ "app_library.category_themes", "app_library.category_utilities", "app_library.category_misc" ]);
        await pick("tracker");
        await choose("app_library.category_utilities");
        expect(headings()).toEqual([ "app_library.category_utilities" ]);
        expect(names()).toEqual([ "tracker" ]);
        expect(importButton().disabled).toBe(false);

        await choose("app_library.category_themes");
        expect(names()).toEqual([ "server" ]);
        expect(importButton().disabled).toBe(true);
    });

    it("reports an unreachable library or zip, and can try again", async () => {
        online = false;
        await mount();
        expect(container.textContent).toContain("app_library.load_failed");
        online = true;
        await act(async () => container.querySelector<HTMLElement>(".no-items button")?.click());
        await settle();
        expect(names()).toEqual([ "server", "tracker", "plain" ]);

        const showError = vi.spyOn(toast, "showError").mockImplementation(() => {});
        zipStatus = 404;
        await pick("tracker");
        await pressImport();
        expect(showError).toHaveBeenCalledOnce();
        expect(upload).not.toHaveBeenCalled();
    });

    async function mount() {
        const { Panel } = provider;
        function Dialog() {
            const [ footer, setFooter ] = useState<ComponentChildren>(null);
            return <><Panel parentNoteId="parent" closeDialog={closeDialog} setFooter={setFooter} /><footer>{footer}</footer></>;
        }
        await act(async () => {
            container = renderInto(<Dialog />);
        });
        await settle();
    }

    /** Waits for the list or the zip, whose bodies are read as streams. */
    async function settle() {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
    }

    function importButton() {
        const button = container.querySelector<HTMLButtonElement>("footer button");
        if (!button) throw new Error("no import button");
        return button;
    }

    async function pressImport() {
        await act(async () => importButton().click());
        await settle();
    }

    function names() {
        return [ ...container.querySelectorAll(".selectable-card-name") ].map((name) => name.textContent);
    }

    function headings() {
        return [ ...container.querySelectorAll(".app-library-list h5") ].map((heading) => heading.textContent);
    }

    async function choose(category: string) {
        const button = [ ...container.querySelectorAll<HTMLElement>(".app-library-categories button") ]
            .find((entry) => entry.textContent?.startsWith(category));
        if (!button) throw new Error(`no ${category} button`);
        await act(async () => button.click());
    }

    async function pick(name: string) {
        const card = [ ...container.querySelectorAll<HTMLElement>(".selectable-card") ]
            .find((entry) => entry.querySelector(".selectable-card-name")?.textContent === name);
        if (!card) throw new Error(`no ${name} card`);
        await act(async () => card.click());
    }

    async function search(text: string) {
        const box = container.querySelector<HTMLInputElement>("input[type=search]");
        if (!box) throw new Error("no search box");
        await act(async () => {
            box.value = text;
            box.dispatchEvent(new Event("input", { bubbles: true }));
        });
    }

    /** The text of the last confirmation. */
    function warning() {
        const message = confirm.mock.lastCall?.[0];
        if (!isValidElement(message)) throw new Error("no warning was shown");
        return renderInto(message).textContent;
    }
});
