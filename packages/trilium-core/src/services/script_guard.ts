import { getLog } from "./log.js";
import type { ScriptRecordNote } from "./script.js";
import ws from "./ws.js";

/** The code that one note adds to a bundle, as it runs: a JSX note is compiled. */
export interface ScriptSource {
    /** The note that holds the code, or `null` for code that comes from elsewhere. */
    noteId: string | null;
    title: string;
    code: string;
    kind: "javascript" | "html";
}

export interface GuardedScript {
    env: "backend" | "frontend";
    title: string;
    sources: ScriptSource[];
}

/** Throws {@link ScriptHeldError} for a script that must not run. */
export type ScriptGuard = (script: GuardedScript) => void;

/** A script that waits for the approval of somebody else, or that was declined. */
export class ScriptHeldError extends Error {
    constructor(message: string, readonly noteId: string | null) {
        super(message);
        this.name = "ScriptHeldError";
    }
}

let guard: ScriptGuard | undefined;
/** The messages shown so far, so that a script that runs every hour is reported once. */
const announced = new Set<string>();

/** Sets the check that every script passes before it runs. Without one, every script passes. */
export function setScriptGuard(scriptGuard: ScriptGuard | undefined) {
    guard = scriptGuard;
    announced.clear();
}

export function hasScriptGuard() {
    return !!guard;
}

/** @throws ScriptHeldError for a script that the guard holds back. */
export function checkScript(script: GuardedScript) {
    guard?.(script);
}

/**
 * Tells the user of a held script that nobody waits for, such as a scheduled one or a widget.
 *
 * @returns whether `error` is about a held script.
 */
export function announceHeldScript(error: unknown): boolean {
    let held: unknown = error;
    while (held instanceof Error && !(held instanceof ScriptHeldError)) {
        held = held.cause;
    }
    if (!(held instanceof ScriptHeldError)) {
        return false;
    }
    if (!announced.has(held.message)) {
        announced.add(held.message);
        getLog().info(`Script held: ${held.message}`);
        ws.sendMessageToAllClients({ type: "toast", message: held.message, timeout: 15_000 });
    }
    return true;
}

/**
 * Lists the code of a record in the order in which it runs.
 *
 * @param compile compiles the content of a JSX note.
 * @param override replaces the code of the root note.
 */
export function collectSources(
    record: ScriptRecordNote,
    scriptEnv: string | null,
    compile: (content: string) => string,
    override: string | null = null
): ScriptSource[] {
    if (record.isRepeat) {
        return [];
    }
    const sources = record.children.flatMap((child) => collectSources(child, scriptEnv, compile));
    const { noteId, title, kind } = record;
    if (kind !== "html") {
        const code = override ?? (kind === "jsx" ? compile(record.content) : record.content);
        sources.push({ noteId, title, code, kind: "javascript" });
    } else if (scriptEnv === "frontend") {
        // The backend ignores the markup of a bundle.
        sources.push({ noteId, title, code: record.content, kind: "html" });
    }
    return sources;
}
