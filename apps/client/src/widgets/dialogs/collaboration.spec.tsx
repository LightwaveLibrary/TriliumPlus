import type { NoteCollaboration } from "@triliumnext/commons";
import { act } from "preact/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

import Component from "../../components/component";
import * as clipboard from "../../services/clipboard_ext";
import dialog from "../../services/dialog";
import server from "../../services/server";
import toast from "../../services/toast";
import { buildNote } from "../../test/easy-froca";
import { renderInto } from "../../test/render";
import { ParentComponent } from "../react/react_utils";
import CollaborationDialog from "./collaboration";

vi.mock("../../services/i18n", () => ({
    t: (key: string, params?: Record<string, unknown>) =>
        [ key.replace("collaboration.", ""), ...Object.values(params ?? {}) ].join(" ")
}));

const ME = { id: 1, name: "Me", email: "me@example.com" };
const ANA = { id: 2, name: "Ana", email: "ana@example.com" };
const BEN = { id: 3, name: "", email: "ben@example.com" };

describe("CollaborationDialog", () => {
    let host: Component;
    let container: HTMLElement;
    let put: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.restoreAllMocks();
        put = vi.spyOn(server, "put");
        vi.spyOn(toast, "showMessage").mockReturnValue(undefined);
        buildNote({ id: "project", title: "Project" });
        host = new Component();
        container = renderInto(
            <ParentComponent.Provider value={host}><CollaborationDialog /></ParentComponent.Provider>);
    });

    async function open(collaboration: Partial<NoteCollaboration> = {}) {
        vi.spyOn(server, "get").mockResolvedValue({
            share: null, userId: ME.id, people: [ ME, ANA, BEN ], obstacle: null, ...collaboration
        });
        await act(async () => {
            await host.handleEventInChildren("showCollaborationDialog", { noteId: "project" });
        });
    }

    const shareOf = (role: "owner" | "read") => ({
        id: "s1", rootNoteId: "project", title: "Project", role, owner: role === "owner" ? ME : ANA,
        members: [ { ...(role === "owner" ? ANA : ME), role: "read" as const, accepted: false } ]
    });
    const rows = () => [ ...container.querySelectorAll<HTMLElement>(".collaboration-people li") ];
    const button = (text: string) => [ ...container.querySelectorAll<HTMLButtonElement>(".modal-footer button") ]
        .find((candidate) => candidate.textContent?.trim() === text);

    async function pick(row: number, role: string) {
        const select = rows()[row].querySelector("select");
        if (!select) throw new Error("expected a select");
        await act(async () => {
            select.value = role;
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
    }

    async function submit() {
        await act(async () => {
            container.querySelector("form")?.dispatchEvent(
                new Event("submit", { bubbles: true, cancelable: true }));
        });
    }

    it("invites the picked people, each with their own access", async () => {
        put.mockResolvedValue({ share: shareOf("owner"), isEmailed: true, invitationUrl: "http://x" });
        await open();
        expect(rows().map((row) => row.querySelector(".collaboration-person")?.textContent))
            .toEqual([ "Anaana@example.com", "ben@example.comben@example.com" ]);
        expect(button("invite")?.disabled).toBe(true);

        await pick(0, "read");
        await pick(1, "write");
        await pick(1, "none");
        await pick(1, "write");
        expect(button("invite")?.disabled).toBe(false);
        await submit();

        expect(put).toHaveBeenCalledExactlyOnceWith("collaboration/notes/project", {
            members: [ { id: ANA.id, role: "read" }, { id: BEN.id, role: "write" } ]
        });
        expect(toast.showMessage).toHaveBeenCalledWith("invitations-sent");
        expect(rows()).toEqual([]);
    });

    it("gives the owner the link when no email could be sent", async () => {
        const copy = vi.spyOn(clipboard, "copyTextWithToast").mockResolvedValue(undefined);
        put.mockResolvedValue({ share: shareOf("owner"), isEmailed: false, invitationUrl: "http://plus/s1" });
        await open();
        await pick(0, "read");
        await submit();

        const link = container.querySelector<HTMLInputElement>(".collaboration-link input");
        expect(link?.value).toBe("http://plus/s1");
        act(() => container.querySelector<HTMLButtonElement>(".collaboration-link button")?.click());
        expect(copy).toHaveBeenCalledWith("http://plus/s1");
    });

    it("lets the owner change the access and stop", async () => {
        const confirm = vi.spyOn(dialog, "confirm").mockResolvedValue(true);
        const remove = vi.spyOn(server, "remove").mockResolvedValue(undefined);
        put.mockResolvedValue({ share: shareOf("owner"), isEmailed: false, invitationUrl: "http://x" });
        await open({ share: shareOf("owner") });
        expect(rows()[0].querySelector("select")?.value).toBe("read");
        expect(rows()[0].textContent).toContain("pending ana@example.com");

        await pick(0, "write");
        await submit();
        // Nobody is new, so nobody has to get a link.
        expect(toast.showMessage).toHaveBeenCalledWith("saved");

        await open({ share: shareOf("owner") });
        await act(async () => button("stop")?.click());
        expect(confirm).toHaveBeenCalledWith("stop-confirm Project");
        expect(remove).toHaveBeenCalledWith("collaboration/notes/project");
    });

    it("shows the people to everybody else, who can leave", async () => {
        const confirm = vi.spyOn(dialog, "confirm").mockResolvedValue(false);
        const remove = vi.spyOn(server, "remove").mockResolvedValue(undefined);
        await open({ share: shareOf("read") });
        expect(container.textContent).toContain("shared-by Ana");
        expect(container.querySelector("select")).toBeNull();
        expect(button("save")).toBeUndefined();
        await submit();
        expect(put).not.toHaveBeenCalled();

        await act(async () => button("leave")?.click());
        expect(confirm).toHaveBeenCalledWith("leave-confirm Project");
        expect(remove).not.toHaveBeenCalled();
    });

    it("says why a note can't be shared, and when there is nobody to invite", async () => {
        for (const obstacle of [ "protected", "system", "contains-share" ] as const) {
            await open({ obstacle });
            expect(container.textContent).toContain(`obstacle-${obstacle}`);
            expect(button("invite")).toBeUndefined();
        }
        await open({ people: [ ME ] });
        expect(container.textContent).toContain("no-people");
    });

    it("filters a long list by name and address", async () => {
        const people = Array.from({ length: 9 }, (_, i) => ({ id: 10 + i, name: `Person ${i}`, email: `p${i}@example.com` }));
        await open({ people: [ ME, ...people ] });
        const field = container.querySelector<HTMLInputElement>("input.collaboration-filter");
        if (!field) throw new Error("expected a filter");
        await act(async () => {
            field.value = "p3@";
            field.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(rows().map((row) => row.querySelector(".collaboration-person")?.firstElementChild?.textContent))
            .toEqual([ "Person 3" ]);
    });
});
