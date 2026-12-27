import { getLog, NotFoundError } from "@triliumnext/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HubError } from "../../services/collaboration/hub_client.js";
import * as collaboration from "../../services/collaboration/index.js";
import route from "./collaboration.js";

const request = (params: Record<string, string>, body: unknown = {}) => ({ params, body }) as never;

function mockService() {
    const service = {
        getNote: vi.fn(async (): Promise<unknown> => "note"), setAccess: vi.fn(async () => "access"),
        stopSharing: vi.fn(async () => undefined), getComments: vi.fn(async () => []),
        addComment: vi.fn(async () => [ "comment" ]), deleteComment: vi.fn(async () => undefined)
    };
    vi.spyOn(collaboration, "getCollaboration").mockReturnValue(service as never);
    return service;
}

describe("Collaboration API", () => {
    afterEach(() => vi.restoreAllMocks());

    it("hands each request to the service", async () => {
        const service = mockService();
        expect(await route.getNote(request({ noteId: "a" }))).toBe("note");
        const access = { members: [ { id: 2, role: "read" } ] };
        expect(await route.setAccess(request({ noteId: "a" }, access))).toBe("access");
        expect(service.setAccess).toHaveBeenCalledWith("a", access);
        expect(await route.stop(request({ noteId: "a" }))).toBeUndefined();
        expect(await route.getComments(request({ noteId: "a" }))).toEqual([]);
        expect(await route.addComment(request({ noteId: "a" }, { text: "Hi" }))).toEqual([ "comment" ]);
        expect(service.addComment).toHaveBeenCalledWith("a", "Hi");
        await route.addComment(request({ noteId: "a" }));
        expect(service.addComment).toHaveBeenLastCalledWith("a", "");
        await route.deleteComment(request({ noteId: "a", commentId: "c" }));
        expect(service.deleteComment).toHaveBeenCalledWith("a", "c");
    });

    it("passes the reason of a refusal on, and hides other failures", async () => {
        const logged = vi.spyOn(getLog(), "error").mockImplementation(() => undefined);
        const { getNote } = mockService();

        getNote.mockRejectedValueOnce(new HubError(403, "Only the owner can."));
        expect(await route.getNote(request({ noteId: "a" })))
            .toEqual([ 400, { message: "Only the owner can." } ]);
        getNote.mockRejectedValueOnce(new HubError(404, "It ended."));
        expect(await route.getNote(request({ noteId: "a" }))).toEqual([ 404, { message: "It ended." } ]);
        expect(logged).not.toHaveBeenCalled();

        for (const failure of [ new HubError(401, "Bad token."), new TypeError("fetch failed") ]) {
            getNote.mockRejectedValueOnce(failure);
            const [ status, { message } ] = await route.getNote(request({ noteId: "a" })) as unknown as [ number, { message: string } ];
            expect(status).toBe(503);
            expect(message).not.toContain(failure.message);
        }

        getNote.mockRejectedValueOnce(new NotFoundError("No such note."));
        await expect(route.getNote(request({ noteId: "a" }))).rejects.toThrow("No such note.");
    });

    it("answers that it is unavailable without a gateway", async () => {
        vi.spyOn(getLog(), "error").mockImplementation(() => undefined);
        expect(await route.getNote(request({ noteId: "a" }))).toMatchObject([ 503, {} ]);
    });
});
