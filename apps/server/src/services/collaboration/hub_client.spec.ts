import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { HubClient, HubError } from "./hub_client.js";

describe("HubClient", () => {
    const requests: { method?: string; url?: string; token?: string; body: string }[] = [];
    let answer: { status: number; body: string } = { status: 200, body: "{}" };
    let server: http.Server;
    let hub: HubClient;

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            let body = "";
            req.on("data", (chunk) => (body += chunk));
            req.on("end", () => {
                requests.push({ method: req.method, url: req.url, token: req.headers.authorization, body });
                res.writeHead(answer.status).end(answer.body);
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        hub = new HubClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "secret");
    });

    afterAll(() => new Promise((resolve) => server.close(resolve)));

    it("sends each request with the token of the instance", async () => {
        answer = { status: 200, body: JSON.stringify({ missing: [ "a" ], comments: [], seq: 3, changes: [] }) };
        await hub.getState();
        await hub.createShare("note1", "Title", { members: [ { id: 2, role: "read" } ] });
        await hub.updateAccess("s", { members: [] });
        await hub.getChanges("s", 4);
        expect(await hub.push("s", 4, [])).toMatchObject({ seq: 3 });
        expect(await hub.getMissingContents("s", [ "a", "b" ])).toEqual([ "a" ]);
        await hub.putContent("s", "a/b", new TextEncoder().encode("text"));
        await hub.waitForChange(7, new AbortController().signal);
        await hub.getComments("s", "note1");
        await hub.addComment("s", "note1", "Hello");
        await hub.getScriptDecisions();
        await hub.submitScript({ hash: "h", env: "backend", title: "x", sources: [], findings: [] });
        await hub.deleteComment("s", "c1");
        expect(await hub.takeChangesToTell()).toEqual([]);
        await hub.leaveShare("s");
        await hub.deleteShare("s");

        expect(requests.every(({ token }) => token === "Bearer secret")).toBe(true);
        expect(requests.map(({ method, url, body }) => `${method} ${url} ${body}`.trim())).toEqual([
            "GET /state",
            `POST /shares {"rootNoteId":"note1","title":"Title","members":[{"id":2,"role":"read"}]}`,
            `PUT /shares/s {"members":[]}`,
            "GET /shares/s/changes?since=4",
            `POST /shares/s/changes {"baseSeq":4,"changes":[]}`,
            `POST /shares/s/missing-contents {"ids":["a","b"]}`,
            "PUT /shares/s/contents/a%2Fb text",
            "GET /wait?version=7",
            "GET /shares/s/notes/note1/comments",
            `POST /shares/s/notes/note1/comments {"text":"Hello"}`,
            "GET /scripts",
            `POST /scripts {"hash":"h","env":"backend","title":"x","sources":[],"findings":[]}`,
            "DELETE /shares/s/comments/c1",
            "POST /changes-notice",
            "POST /shares/s/leave",
            "DELETE /shares/s"
        ]);
    });

    it("reads contents as bytes and passes refusals on with their reason", async () => {
        answer = { status: 200, body: "bytes" };
        expect(new TextDecoder().decode(await hub.getContent("s", "a"))).toBe("bytes");

        answer = { status: 409, body: JSON.stringify({ message: "Too late." }) };
        await expect(hub.push("s", 1, [])).rejects.toEqual(new HubError(409, "Too late."));
        answer = { status: 502, body: "no JSON" };
        await expect(hub.getState()).rejects.toMatchObject({ status: 502 });
    });
});
