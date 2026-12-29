import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import becca from "../becca/becca.js";
import type BNote from "../becca/entities/bnote.js";
import { buildNote } from "../test/becca_easy_mocking.js";
import config from "./config.js";
import { getContext } from "./context.js";
import script, { type ScriptRecordNote, runBundle } from "./script.js";
import { announceHeldScript, collectSources, type GuardedScript, ScriptHeldError, setScriptGuard } from "./script_guard.js";
import ws from "./ws.js";

const seen: GuardedScript[] = [];

function buildScript(content: string, env = "backend"): BNote {
    return buildNote({ title: "Script", type: "code", mime: `application/javascript;env=${env}`, content });
}

describe("script guard", () => {
    const wasEnabled = config.Security.backendScriptingEnabled;

    beforeEach(() => {
        seen.length = 0;
        config.Security.backendScriptingEnabled = true;
        setScriptGuard((checked) => {
            seen.push(checked);
            if (checked.sources.some(({ code }) => code.includes("held"))) {
                throw new ScriptHeldError("Held.", null);
            }
        });
    });

    afterEach(() => {
        setScriptGuard(undefined);
        config.Security.backendScriptingEnabled = wasEnabled;
        vi.restoreAllMocks();
    });

    it("sees the code of a script and its modules before it runs", () => {
        const note = buildNote({
            title: "Script", type: "code", mime: "application/javascript;env=backend",
            content: "return tools.two();",
            children: [ {
                title: "tools", type: "code", mime: "application/javascript;env=backend",
                content: "exports.two = () => 2;"
            } ]
        });
        expect(getContext().init(() => script.executeNote(note, {}))).toBe(2);
        expect(seen).toMatchObject([ {
            env: "backend", title: "Script", sources: [
                { title: "tools", code: "exports.two = () => 2;" },
                { noteId: note.noteId, title: "Script", code: "return tools.two();" }
            ]
        } ]);
    });

    it("stops a held script, and tells of one that nobody waits for once", () => {
        const toast = vi.spyOn(ws, "sendMessageToAllClients").mockImplementation(() => undefined);
        const note = buildScript("globalThis.ran = 'held';");
        expect(() => getContext().init(() => script.executeNote(note, {}))).toThrow(ScriptHeldError);
        getContext().init(() => {
            script.executeNoteNoException(note, {});
            script.executeNoteNoException(note, {});
        });
        expect(globalThis).not.toHaveProperty("ran");
        expect(toast.mock.calls.filter(([ message ]) => message.type === "toast")).toHaveLength(1);
    });

    it("checks the scripts of the browser, and keeps the code that was checked out of the answer", () => {
        const bundle = script.getScriptBundleForFrontend(buildScript("return 1;", "frontend"));
        expect(seen).toMatchObject([ { env: "frontend", sources: [ { code: "return 1;" } ] } ]);
        expect(bundle).not.toHaveProperty("sources");
        expect(() => script.getScriptBundleForFrontend(buildScript("held", "frontend"))).toThrow(ScriptHeldError);
    });

    it("finds a held script behind another error, and no other failure", () => {
        vi.spyOn(ws, "sendMessageToAllClients").mockImplementation(() => undefined);
        const held = new ScriptHeldError("Held.", null);
        expect(announceHeldScript(new Error("Load failed", { cause: held }))).toBe(true);
        expect(announceHeldScript(new Error("Load failed"))).toBe(false);
    });

    it("sees compiled JSX, and markup only where it is used", () => {
        const jsx = buildNote({ title: "View", type: "code", mime: "text/jsx", content: "export default () => <b />;" });
        script.getScriptBundleForFrontend(jsx);
        expect(seen[0].sources[0].code).not.toContain("<b />");

        const record = (kind: "javascript" | "html", isRepeat = false, children: ScriptRecordNote[] = []): ScriptRecordNote => ({
            noteId: kind, title: kind, type: "code", mime: "", env: null, kind, content: kind,
            attributes: [], children, isRepeat
        });
        const root = record("javascript", false, [ record("html"), record("javascript", true) ]);
        const kinds = (env: string) => collectSources(root, env, (code) => code).map(({ kind }) => kind);
        expect(kinds("frontend")).toEqual([ "html", "javascript" ]);
        expect(kinds("backend")).toEqual([ "javascript" ]);
    });

    it("checks a bundle that was not built from notes as a whole", () => {
        expect(getContext().init(() => runBundle({ script: "return 3;", html: "" }))).toBe(3);
        expect(seen).toMatchObject([ { title: "", sources: [ { noteId: null, title: "", code: "return 3;" } ] } ]);
        expect(getContext().init(() => script.executeScript(
            "() => 4", undefined as never, "root", buildScript("return 1;").noteId, "notes", "root", becca))).toBe(4);
    });

    it("leaves data out of the code of a call from the browser", () => {
        const note = buildScript("return 1;", "frontend");
        const result = getContext().init(() => script.executeScript(
            "(a, f) => f(a)", [ "secret data", "!@#Function: (x) => x.length" ],
            note.noteId, note.noteId, "notes", note.noteId, becca));
        expect(result).toBe(11);
        const code = seen[0].sources.at(-1)?.code;
        expect(code).toContain("(undefined,(x) => x.length)");
        expect(code).not.toContain("secret data");
    });
});
