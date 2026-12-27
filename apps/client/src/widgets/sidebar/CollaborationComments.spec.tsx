import { act } from "preact/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

import appContext from "../../components/app_context";
import Component from "../../components/component";
import type FNote from "../../entities/fnote";
import dialog from "../../services/dialog";
import options from "../../services/options";
import server from "../../services/server";
import { buildNote } from "../../test/easy-froca";
import { renderInto } from "../../test/render";
import { CollaborationBadge } from "../layout/CollaborationBadge";
import { ParentComponent } from "../react/react_utils";
import CollaborationComments from "./CollaborationComments";

const shown = vi.hoisted(() => ({ note: null as FNote | null }));
vi.mock("../react/hooks/tree", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../react/hooks/tree")>()),
    useActiveNoteContext: () => ({ note: shown.note })
}));
vi.mock("../react/hooks/note_context", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../react/hooks/note_context")>()),
    useNoteContext: () => ({ note: shown.note })
}));
vi.mock("../../services/i18n", () => ({
    t: (key: string, params?: { count?: number }) => [ key, params?.count ].filter(Boolean).join(" ")
}));

const comment = (id: string, canDelete: boolean) => ({
    id, noteId: "shared", authorId: 2, authorName: "Ana", text: `Text ${id}`, createdAt: 1_700_000_000_000, canDelete
});

describe("comments on a shared note", () => {
    let host: Component;
    let get: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.restoreAllMocks();
        options.set("rightPaneCollapsedItems", "[]");
        host = new Component();
        shown.note = buildNote({ id: "shared", title: "Shared", "#collaboration": "read" });
        get = vi.spyOn(server, "getWithSilentErrors").mockResolvedValue([ comment("a", true), comment("b", false) ]);
    });

    async function show(element: preact.JSX.Element) {
        let container: HTMLElement | undefined;
        await act(async () => {
            container = renderInto(<ParentComponent.Provider value={host}>{element}</ParentComponent.Provider>);
        });
        if (!container) throw new Error("nothing rendered");
        return container;
    }

    it("lists, adds and deletes comments, also with read access", async () => {
        const post = vi.spyOn(server, "post").mockResolvedValue(undefined);
        const remove = vi.spyOn(server, "remove").mockResolvedValue(undefined);
        vi.spyOn(dialog, "confirm").mockResolvedValue(true);
        const container = await show(<CollaborationComments />);
        expect(get).toHaveBeenCalledWith("collaboration/notes/shared/comments");
        const items = [ ...container.querySelectorAll("li") ];
        expect(items.map((item) => item.querySelector(".collaboration-comment-text")?.textContent)).toEqual([ "Text a", "Text b" ]);
        expect(items.map((item) => !!item.querySelector("button"))).toEqual([ true, false ]);

        const field = container.querySelector("textarea");
        const submit = container.querySelector<HTMLButtonElement>("form button");
        if (!field || !submit) throw new Error("expected a form");
        expect(submit.disabled).toBe(true);
        await act(async () => {
            field.value = "New one";
            field.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(submit.disabled).toBe(false);
        await act(async () => {
            field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
        });
        expect(post).toHaveBeenCalledExactlyOnceWith("collaboration/notes/shared/comments", { text: "New one" });
        expect(field.value).toBe("");
        expect(get).toHaveBeenCalledTimes(2);

        await act(async () => items[0].querySelector("button")?.click());
        expect(remove).toHaveBeenCalledWith("collaboration/notes/shared/comments/a");
    });

    it("reads the comments again when somebody writes one", async () => {
        const container = await show(<CollaborationComments />);
        get.mockResolvedValue([]);
        await act(async () => {
            await host.handleEventInChildren("collaborationChanged", {});
        });
        expect(container.querySelector(".collaboration-comments-empty")).not.toBeNull();
    });

    it("counts the comments on the badge, which a private note doesn't have", async () => {
        const container = await show(<CollaborationBadge />);
        expect(container.querySelector(".collaboration-badge .text-inner")?.textContent).toBe("collaboration.badge-with-comments 2");

        const triggerEvent = vi.spyOn(appContext, "triggerEvent").mockResolvedValue(undefined);
        const toggle = container.querySelector<HTMLElement>(".dropdown-collaboration-badge button");
        act(() => {
            toggle?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
            toggle?.click();
        });
        const item = await vi.waitFor(() => {
            const found = [ ...document.querySelectorAll<HTMLElement>(".dropdown-item") ]
                .find((candidate) => candidate.textContent?.includes("collaboration.comments"));
            if (!found) throw new Error("expected the menu");
            return found;
        });
        await act(async () => item.click());
        expect(triggerEvent).toHaveBeenCalledWith("selectRightPaneTab", { tabId: "comments", peek: true });

        get.mockClear();
        shown.note = buildNote({ id: "private", title: "Private" });
        const other = await show(<CollaborationBadge />);
        expect(other.querySelector(".collaboration-badge")).toBeNull();
        expect(get).not.toHaveBeenCalled();
    });

    it("locks a note that is shared for reading, and no other", () => {
        expect([ shown.note?.isContentWritable, shown.note?.isMetadataReadOnly ]).toEqual([ false, true ]);
        for (const role of [ "write", "owner" ]) {
            const note = buildNote({ title: "Note", "#collaboration": role });
            expect([ note.isContentWritable, note.isMetadataReadOnly ]).toEqual([ true, false ]);
        }
    });
});
