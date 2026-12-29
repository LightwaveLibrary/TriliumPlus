import express, { type NextFunction, type Request, type Response } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { ChangeNotices } from "./change_notices.ts";
import { type Access, type Change, CollaborationError, type CollaborationStore, type Member, type PeopleDirectory, type ShareView } from "./collaboration.ts";
import { hashToken, newToken, type ReviewStatus } from "./db.ts";
import { ReviewError } from "./script_reviews.ts";

/** As large as the largest content that Trilium stores. */
const MAX_CONTENT = "400mb";
const WAIT_MS = 25_000;

type Req = Request<Record<string, string>> & { userId?: number };

export interface CollaborationServerOptions {
    store: CollaborationStore;
    people: PeopleDirectory;
    notices: ChangeNotices;
    /** Records who shared what with whom, without the title of the note. */
    audit(action: string, userId: number, detail: string): void;
    /** Sends each new person the link to their invitation. Resolves to whether the emails went out. */
    invite(share: ShareView, invited: Member[]): Promise<boolean>;
    /** The scripts of the person that an administrator has to approve. */
    scripts: {
        submit(userId: number, body: unknown): ReviewStatus;
        decisions(userId: number): Record<string, ReviewStatus>;
    };
    /** Where an invited person answers, for the owner to pass on without email. */
    invitationUrl(share: ShareView): string;
}

/**
 * The address through which each user's Trilium reaches the shared notes. It listens on 127.0.0.1 only, on
 * a port of its own, so it isn't reachable through the public site. Every Trilium gets a token when it
 * starts, which says whose it is.
 */
export class CollaborationServer {
    private readonly server: http.Server;
    private readonly tokens = new Map<string, number>();
    private readonly options: CollaborationServerOptions;
    private listening: Promise<string> | undefined;

    constructor(options: CollaborationServerOptions) {
        this.options = options;
        this.server = http.createServer(this.buildApp());
    }

    /** The variables that connect the Trilium of `userId`. Its earlier token stops working. */
    async instanceEnv(userId: number): Promise<Record<string, string>> {
        const url = await this.listen();
        for (const [ hash, id ] of this.tokens) if (id === userId) this.tokens.delete(hash);
        const token = newToken();
        this.tokens.set(hashToken(token), userId);
        return { TRILIUM_COLLABORATION_URL: url, TRILIUM_COLLABORATION_TOKEN: token };
    }

    async close() {
        if (!this.listening) return;
        await this.listening;
        const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
        this.server.closeAllConnections();
        await closed;
    }

    private listen(): Promise<string> {
        this.listening ??= new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(this.server.address() as AddressInfo).port}`));
        });
        return this.listening;
    }

    private buildApp() {
        const { store, people, notices, audit, invite, invitationUrl, scripts } = this.options;
        const app = express();
        app.disable("x-powered-by");

        app.use((req: Req, res: Response, next: NextFunction) => {
            const token = /^Bearer (\S+)$/.exec(req.get("authorization") ?? "")?.[1];
            const userId = token ? this.tokens.get(hashToken(token)) : undefined;
            if (userId === undefined || !people.listActive().some((person) => person.id === userId)) {
                res.status(401).json({ message: "Not signed in." });
                return;
            }
            req.userId = userId;
            next();
        });

        const user = (req: Req) => req.userId as number;
        const json = express.json({ limit: "100mb" });

        app.get("/state", (req: Req, res) => {
            const version = store.version(user(req));
            res.json({ version, userId: user(req), people: people.listInvitable(), shares: store.listShares(user(req)) });
        });

        app.get("/wait", async (req: Req, res) => {
            const gone = new AbortController();
            res.once("close", () => gone.abort());
            const version = await store.waitForChange(user(req), Number(req.query.version), WAIT_MS, gone.signal);
            if (!res.destroyed) res.json({ version });
        });

        app.post("/changes-notice", (req: Req, res) => {
            res.json({ changes: notices.takeForBell(user(req)) });
        });

        app.get("/scripts", (req: Req, res) => {
            res.json({ decisions: scripts.decisions(user(req)) });
        });

        app.post("/scripts", json, (req: Req, res) => {
            res.json({ status: scripts.submit(user(req), req.body) });
        });

        app.post("/shares", json, async (req: Req, res) => {
            const { rootNoteId, title } = req.body as { rootNoteId?: unknown; title?: unknown };
            const { share, invited } = store.createShare(user(req), String(rootNoteId), String(title ?? ""), readAccess(req.body));
            audit("collaboration-started", user(req), describeAccess(share));
            res.json({ share, isEmailed: await invite(share, invited), invitationUrl: invitationUrl(share) });
        });

        app.put("/shares/:id", json, async (req: Req, res) => {
            const { share, invited } = store.updateAccess(user(req), req.params.id, readAccess(req.body));
            audit("collaboration-changed", user(req), describeAccess(share));
            res.json({ share, isEmailed: await invite(share, invited), invitationUrl: invitationUrl(share) });
        });

        app.delete("/shares/:id", (req: Req, res) => {
            store.deleteShare(user(req), req.params.id);
            audit("collaboration-stopped", user(req), "");
            res.json({});
        });

        app.post("/shares/:id/leave", (req: Req, res) => {
            store.leaveShare(user(req), req.params.id);
            audit("collaboration-left", user(req), "");
            res.json({});
        });

        app.get("/shares/:id/changes", (req: Req, res) => {
            res.json(store.changesSince(user(req), req.params.id, Number(req.query.since) || 0));
        });

        app.post("/shares/:id/changes", json, (req: Req, res) => {
            const { baseSeq, changes } = req.body as { baseSeq?: unknown; changes?: unknown };
            if (typeof baseSeq !== "number" || !Array.isArray(changes)) throw new CollaborationError(400, "Bad push.");
            res.json(store.push(user(req), req.params.id, baseSeq, changes as Change[]));
        });

        app.post("/shares/:id/missing-contents", json, (req: Req, res) => {
            const { ids } = req.body as { ids?: unknown };
            if (!Array.isArray(ids)) throw new CollaborationError(400, "Bad list.");
            res.json({ missing: store.missingContents(user(req), req.params.id, ids.map(String)) });
        });

        app.put("/shares/:id/contents/:contentId", express.raw({ type: () => true, limit: MAX_CONTENT }), (req: Req, res) => {
            // An empty body is not parsed, so it arrives as an object or not at all.
            store.putContent(user(req), req.params.id, req.params.contentId, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
            res.json({});
        });

        app.get("/shares/:id/contents/:contentId", (req: Req, res) => {
            res.type("application/octet-stream").send(store.getContent(user(req), req.params.id, req.params.contentId));
        });

        app.get("/shares/:id/notes/:noteId/comments", (req: Req, res) => {
            res.json({ comments: store.listComments(user(req), req.params.id, req.params.noteId) });
        });

        app.post("/shares/:id/notes/:noteId/comments", json, (req: Req, res) => {
            store.addComment(user(req), req.params.id, req.params.noteId, String((req.body as { text?: unknown }).text ?? ""));
            res.json({ comments: store.listComments(user(req), req.params.id, req.params.noteId) });
        });

        app.delete("/shares/:id/comments/:commentId", (req: Req, res) => {
            store.deleteComment(user(req), req.params.id, req.params.commentId);
            res.json({});
        });

        app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
            const status = error instanceof CollaborationError || error instanceof ReviewError ? error.status : (error as { status?: number }).status ?? 500;
            if (status >= 500) console.error("[collaboration]", error);
            if (!res.headersSent) res.status(status).json({ message: status >= 500 ? "The gateway failed." : (error as Error).message });
        });
        return app;
    }
}

function readAccess(body: unknown): Access {
    const { members } = (body ?? {}) as { members?: unknown };
    return (Array.isArray(members) ? members : []).map((member: { id?: unknown; role?: unknown } | null) => ({
        id: Number(member?.id),
        role: member?.role as Access[number]["role"]
    }));
}

function describeAccess({ id, members }: ShareView): string {
    return [ `share ${id.slice(0, 8)}`, ...members.map((member) => `${member.email}: ${member.role}`) ].join(", ").slice(0, 500);
}
