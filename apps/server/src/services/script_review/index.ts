import { type GuardedScript, getLog, ScriptHeldError, setScriptGuard, utils } from "@triliumnext/core";
import { createHash } from "crypto";
import { t } from "i18next";

import {
    HubClient, HubError, type ReviewStatus, type ScriptFinding
} from "../collaboration/hub_client.js";
import { isWrittenByOthers } from "../collaboration/state.js";
import { analyzeScript } from "./analyze.js";

/** How long the start waits for the decisions. A script that is approved is held until they are here. */
const LOAD_TIMEOUT_MS = 3_000;
const MAX_CACHED = 1_000;

let review: ScriptReview | undefined;

/** Has every script checked before it runs, when a TriliumPlus gateway runs this Trilium. */
export async function startScriptReview() {
    const { TRILIUM_COLLABORATION_URL: url, TRILIUM_COLLABORATION_TOKEN: token } = process.env;
    if (!url || !token || review) {
        return;
    }
    review = new ScriptReview(new HubClient(url, token));
    setScriptGuard((script) => review?.check(script));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
        review.refresh(),
        new Promise((resolve) => { timer = setTimeout(resolve, LOAD_TIMEOUT_MS); })
    ]);
    clearTimeout(timer);
}

/** Gets the decisions of the administrators again. */
export async function refreshScriptDecisions() {
    await review?.refresh();
}

/**
 * Lets scripts run that nothing suspicious is found in, and holds the other ones until an administrator
 * approves them. An approval counts for the exact code that was approved.
 */
export class ScriptReview {
    private decisions: Record<string, ReviewStatus> = {};
    private readonly findings = new Map<string, ScriptFinding[]>();
    private readonly submitting = new Set<string>();

    constructor(
        private readonly hub: Pick<HubClient, "getScriptDecisions" | "submitScript">,
        private readonly isFromOthers: (noteId: string) => boolean = isWrittenByOthers
    ) {}

    async refresh() {
        try {
            this.decisions = await this.hub.getScriptDecisions();
        } catch (e) {
            logFailure("could not get the decisions about scripts", e);
        }
    }

    /** @throws ScriptHeldError for a script that is not approved. */
    check(script: GuardedScript) {
        const { env, title, sources } = script;
        const foreign = sources.filter(({ noteId }) => noteId !== null && this.isFromOthers(noteId));
        // A script in the browser reaches no more than its user does, so the user's own code is fine.
        if (env === "frontend" && !foreign.length) {
            return;
        }

        const hash = hashScript(script);
        const findings = [
            ...foreign.map(({ title: note }): ScriptFinding => ({
                severity: "high",
                message: "Was written or changed by another person, and would run with the access of this one.",
                note, line: null, excerpt: ""
            })),
            ...this.analyze(hash, script)
        ];
        const status = this.decisions[hash];
        if (!findings.length || status === "approved") {
            return;
        }
        if (!status) {
            void this.submit(hash, script, findings);
        }
        const noteId = sources.at(-1)?.noteId ?? null;
        throw new ScriptHeldError(
            t(status === "declined" ? "script.declined" : "script.held", { title }), noteId);
    }

    private analyze(hash: string, { env, sources }: GuardedScript) {
        let findings = this.findings.get(hash);
        if (!findings) {
            findings = analyzeScript(env, sources);
            if (this.findings.size >= MAX_CACHED) {
                this.findings.clear();
            }
            this.findings.set(hash, findings);
        }
        return findings;
    }

    private async submit(hash: string, script: GuardedScript, findings: ScriptFinding[]) {
        if (this.submitting.has(hash)) {
            return;
        }
        this.submitting.add(hash);
        try {
            const { env, title, sources } = script;
            this.decisions[hash] = await this.hub.submitScript({
                hash, env, title, findings,
                sources: sources.map(({ title, code }) => ({ title, code }))
            });
        } catch (e) {
            // The next run of the script tries again.
            logFailure(`could not ask for the approval of the script "${script.title}"`, e);
        } finally {
            this.submitting.delete(hash);
        }
    }
}

/**
 * Identifies the code of a script. The title of the script itself is left out, so that it can be renamed,
 * but the ones of its modules decide what the script loads.
 */
export function hashScript({ env, sources }: GuardedScript) {
    const parts = sources.map(({ title, kind, code }, index) =>
        [ index === sources.length - 1 ? "" : title, kind, code ]);
    return createHash("sha256").update(JSON.stringify([ env, parts ])).digest("hex");
}

function logFailure(what: string, e: unknown) {
    const message = e instanceof HubError ? `${e.status} ${e.message}`
        : utils.safeExtractMessageAndStackFromError(e)[0];
    getLog().error(`Scripts: ${what}: ${message}`);
}
