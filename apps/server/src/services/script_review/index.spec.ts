import { type GuardedScript, ScriptHeldError, setScriptGuard } from "@triliumnext/core";
import config from "@triliumnext/core/src/services/config.js";
import { runBundle } from "@triliumnext/core/src/services/script.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HubClient, HubError, type ReviewStatus, type ScriptSubmission } from "../collaboration/hub_client.js";
import { hashScript, refreshScriptDecisions, ScriptReview, startScriptReview } from "./index.js";

function script(code: string, env: GuardedScript["env"] = "backend", title = "My script"): GuardedScript {
    return { env, title, sources: [ { noteId: "abc", title, code, kind: "javascript" } ] };
}

function setUp(fromOthers: string[] = []) {
    const decisions: Record<string, ReviewStatus> = {};
    const submitScript = vi.fn(async ({ hash }: ScriptSubmission) => decisions[hash] ??= "pending");
    const review = new ScriptReview(
        { getScriptDecisions: async () => ({ ...decisions }), submitScript },
        (noteId) => fromOthers.includes(noteId));
    return { decisions, submitScript, review };
}

const SUSPICIOUS = script("fetch('https://example.com')");

describe("ScriptReview", () => {
    it("runs a harmless script, and holds a suspicious one until it is approved", async () => {
        const { decisions, submitScript, review } = setUp();
        expect(() => review.check(script("return 1 + 1;"))).not.toThrow();
        expect(submitScript).not.toHaveBeenCalled();

        expect(() => review.check(SUSPICIOUS)).toThrow(ScriptHeldError);
        expect(() => review.check(SUSPICIOUS)).toThrow(ScriptHeldError);
        expect(submitScript).toHaveBeenCalledOnce();
        expect(submitScript.mock.calls[0][0]).toMatchObject({
            hash: hashScript(SUSPICIOUS), env: "backend", title: "My script",
            sources: [ { title: "My script", code: "fetch('https://example.com')" } ],
            findings: [ { severity: "medium", note: "My script", line: 1 } ]
        });

        decisions[hashScript(SUSPICIOUS)] = "approved";
        await review.refresh();
        expect(() => review.check(SUSPICIOUS)).not.toThrow();
        // Another version needs another approval, and a new title doesn't.
        expect(() => review.check(script("fetch('https://example.org')"))).toThrow(ScriptHeldError);
        expect(() => review.check(script("fetch('https://example.com')", "backend", "Renamed"))).not.toThrow();

        decisions[hashScript(SUSPICIOUS)] = "declined";
        await review.refresh();
        expect(() => review.check(SUSPICIOUS)).toThrow(ScriptHeldError);
    });

    it("holds the code of other people, also in the browser", () => {
        const own = setUp();
        expect(() => own.review.check(script("fetch('/x')", "frontend"))).not.toThrow();

        const foreign = setUp([ "abc" ]);
        expect(() => foreign.review.check(script("return 1;", "frontend"))).toThrow(ScriptHeldError);
        expect(() => foreign.review.check(script("return 1;"))).toThrow(ScriptHeldError);
        expect(foreign.submitScript.mock.calls[0][0].findings[0].message).toContain("another person");
    });

    it("keeps holding scripts while the gateway doesn't answer, and asks again", async () => {
        const { submitScript, review } = setUp();
        submitScript.mockRejectedValueOnce(new Error("offline"));
        expect(() => review.check(SUSPICIOUS)).toThrow(ScriptHeldError);
        await new Promise((resolve) => setTimeout(resolve));
        expect(() => review.check(SUSPICIOUS)).toThrow(ScriptHeldError);
        expect(submitScript).toHaveBeenCalledTimes(2);
    });

    it("starts over with the checks once there are many scripts, and passes code without a note", () => {
        const { review } = setUp();
        for (let i = 0; i <= 1_000; i++) {
            review.check({ env: "backend", title: "x", sources: [
                { noteId: null, title: "x", code: `return ${i};`, kind: "javascript" }
            ] });
        }
        expect(() => review.check({ env: "backend", title: "x", sources: [
            { noteId: null, title: "x", code: "fetch('a')", kind: "javascript" }
        ] })).toThrow(expect.objectContaining({ noteId: null }));
        expect(() => review.check({ env: "backend", title: "x", sources: [] })).not.toThrow();
    });

    it("goes on without the decisions when the gateway refuses", async () => {
        const review = new ScriptReview({
            getScriptDecisions: async () => { throw new HubError(401, "Not signed in."); },
            submitScript: async () => "pending"
        }, () => false);
        await review.refresh();
        expect(() => review.check(SUSPICIOUS)).toThrow(ScriptHeldError);
    });

    it("tells modules apart by their titles", () => {
        const withModule = (title: string): GuardedScript => ({
            env: "backend", title: "x", sources: [
                { noteId: "m", title, code: "exports.a = 1", kind: "javascript" }, ...script("a").sources
            ]
        });
        expect(hashScript(withModule("a"))).not.toBe(hashScript(withModule("b")));
    });
});

describe("startScriptReview", () => {
    afterEach(() => {
        setScriptGuard(undefined);
        vi.unstubAllEnvs();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("guards the scripts only behind a gateway, and doesn't wait for it forever", async () => {
        const getDecisions = vi.spyOn(HubClient.prototype, "getScriptDecisions")
            .mockReturnValue(new Promise(() => {}));
        vi.spyOn(HubClient.prototype, "submitScript").mockResolvedValue("pending");
        const run = () => runBundle({ script: "fetch('x')", html: "" });

        vi.stubEnv("TRILIUM_COLLABORATION_URL", "");
        await startScriptReview();
        await refreshScriptDecisions();
        expect(getDecisions).not.toHaveBeenCalled();

        vi.stubEnv("TRILIUM_COLLABORATION_URL", "http://127.0.0.1:1");
        vi.stubEnv("TRILIUM_COLLABORATION_TOKEN", "");
        await startScriptReview();
        expect(getDecisions).not.toHaveBeenCalled();

        vi.stubEnv("TRILIUM_COLLABORATION_TOKEN", "token");
        vi.useFakeTimers();
        const started = startScriptReview();
        await vi.advanceTimersByTimeAsync(3_000);
        await started;
        expect(getDecisions).toHaveBeenCalledOnce();
        const wasEnabled = config.Security.backendScriptingEnabled;
        config.Security.backendScriptingEnabled = true;
        expect(run).toThrow(ScriptHeldError);
        config.Security.backendScriptingEnabled = wasEnabled;

        await startScriptReview();
        getDecisions.mockResolvedValue({});
        await refreshScriptDecisions();
        expect(getDecisions).toHaveBeenCalledTimes(2);
    });
});
