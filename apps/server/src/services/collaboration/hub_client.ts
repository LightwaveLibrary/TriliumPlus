import type {
    CollaborationAccessRequest, CollaborationComment, CollaborationInviteResponse,
    CollaborationPerson, CollaborationShare
} from "@triliumnext/commons";

/** One entity of a shared subtree: a note, its content, a branch, an attribute or an attachment. */
export interface Change {
    /** `<kind>:<id>`, where the ID of a branch is `<parentNoteId>/<noteId>`. */
    key: string;
    deleted: boolean;
    data: Record<string, unknown> | null;
    contentId: string | null;
    /** The UTC date of the change, which settles a conflict. */
    modified: string;
}

export interface HubShare extends CollaborationShare {
    seq: number;
}

/** A shared note that other people changed since the last notice. */
export interface NoteChange {
    noteId: string;
    title: string;
    kind: "added" | "changed" | "deleted";
    /** The names of the people who did it, which is empty when their accounts are gone. */
    authors: string[];
    /** The note or folder that was shared, which can be the note itself. */
    rootNoteId: string;
    rootTitle: string;
}

export interface HubState {
    version: number;
    userId: number;
    people: CollaborationPerson[];
    shares: HubShare[];
}

export type ReviewStatus = "pending" | "approved" | "declined";

/** Something that a script does and that an administrator has to know of. */
export interface ScriptFinding {
    severity: "high" | "medium";
    message: string;
    /** The title of the note that holds the code. */
    note: string;
    line: number | null;
    excerpt: string;
}

export interface ScriptSubmission {
    hash: string;
    env: "backend" | "frontend";
    title: string;
    sources: { title: string; code: string }[];
    findings: ScriptFinding[];
}

/** A refusal of the gateway, with its HTTP status and a message for the user. */
export class HubError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Talks to the gateway of TriliumPlus, which keeps the shared notes of the organization and hands
 * the changes of each person to the others.
 */
export class HubClient {
    constructor(private readonly url: string, private readonly token: string) {}

    getState() {
        return this.json<HubState>("GET", "/state");
    }

    /** Resolves when something changed since `version`, or after a while without a change. */
    waitForChange(version: number, signal: AbortSignal) {
        return this.json<{ version: number }>("GET", `/wait?version=${version}`, undefined, signal);
    }

    /** What to tell the user of now. The gateway gives each change once, and at most once an hour. */
    async takeChangesToTell() {
        const { changes } = await this.json<{ changes: NoteChange[] }>("POST", "/changes-notice");
        return changes;
    }

    createShare(rootNoteId: string, title: string, { members }: CollaborationAccessRequest) {
        return this.json<CollaborationInviteResponse>(
            "POST", "/shares", { rootNoteId, title, members });
    }

    updateAccess(shareId: string, { members }: CollaborationAccessRequest) {
        return this.json<CollaborationInviteResponse>("PUT", `/shares/${shareId}`, { members });
    }

    deleteShare(shareId: string) {
        return this.json("DELETE", `/shares/${shareId}`);
    }

    leaveShare(shareId: string) {
        return this.json("POST", `/shares/${shareId}/leave`);
    }

    getChanges(shareId: string, since: number) {
        return this.json<{ seq: number; changes: Change[] }>(
            "GET", `/shares/${shareId}/changes?since=${since}`);
    }

    /** Fails with the status 409 when others changed the share since `baseSeq`. */
    push(shareId: string, baseSeq: number, changes: Change[]) {
        return this.json<{ seq: number }>(
            "POST", `/shares/${shareId}/changes`, { baseSeq, changes });
    }

    async getMissingContents(shareId: string, ids: string[]) {
        const { missing } = await this.json<{ missing: string[] }>(
            "POST", `/shares/${shareId}/missing-contents`, { ids });
        return missing;
    }

    async putContent(shareId: string, contentId: string, content: Uint8Array) {
        await this.request("PUT", `/shares/${shareId}/contents/${encodeURIComponent(contentId)}`, {
            headers: { "content-type": "application/octet-stream" },
            body: content as Uint8Array<ArrayBuffer>
        });
    }

    async getContent(shareId: string, contentId: string) {
        const response = await this.request(
            "GET", `/shares/${shareId}/contents/${encodeURIComponent(contentId)}`);
        return new Uint8Array(await response.arrayBuffer());
    }

    async getComments(shareId: string, noteId: string) {
        const { comments } = await this.json<{ comments: CollaborationComment[] }>(
            "GET", `/shares/${shareId}/notes/${noteId}/comments`);
        return comments;
    }

    async addComment(shareId: string, noteId: string, text: string) {
        const { comments } = await this.json<{ comments: CollaborationComment[] }>(
            "POST", `/shares/${shareId}/notes/${noteId}/comments`, { text });
        return comments;
    }

    deleteComment(shareId: string, commentId: string) {
        return this.json("DELETE", `/shares/${shareId}/comments/${encodeURIComponent(commentId)}`);
    }

    /** What the administrators decided about the scripts of the user, by the hash of each. */
    async getScriptDecisions() {
        const { decisions } = await this.json<{ decisions: Record<string, ReviewStatus> }>("GET", "/scripts");
        return decisions;
    }

    /** Asks the administrators to approve a script, and resolves to what they decided so far. */
    async submitScript(script: ScriptSubmission) {
        const { status } = await this.json<{ status: ReviewStatus }>("POST", "/scripts", script);
        return status;
    }

    private async json<T = unknown>(
        method: string, path: string, body?: unknown, signal?: AbortSignal
    ): Promise<T> {
        const response = await this.request(method, path, {
            signal,
            ...(body !== undefined && {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body)
            })
        });
        return await response.json() as T;
    }

    private async request(method: string, path: string, init: RequestInit = {}) {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const response = await fetch(this.url + path, {
            ...init,
            method,
            headers: { ...init.headers, authorization: `Bearer ${this.token}` },
            signal: init.signal ? AbortSignal.any([ init.signal, timeout ]) : timeout
        });
        if (!response.ok) {
            const { message } = await response.json().catch(() => ({})) as { message?: string };
            throw new HubError(response.status, message ?? `The gateway answered ${response.status}.`);
        }
        return response;
    }
}
