import { randomInt } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { GatewayDb, SyncConnection, User } from "./db.ts";
import type { InstanceManager } from "./instances.ts";
import { hashPassword, verifyPassword } from "./passwords.ts";
import { proxyHttp } from "./proxy.ts";
import type { RateLimiter } from "./rate_limit.ts";

/** Where the sync addresses are. The token of the connection follows. */
export const SYNC_PATH = "/plus/sync";
/** Tells the user's Trilium that a request came through a sync address, and not from a signed-in browser. */
export const SYNC_HEADER = "x-triliumplus-sync";
export const MAX_SYNC_CONNECTIONS = 10;
const SETUP_TTL_MS = 24 * 60 * 60 * 1000;

const SEED = "GET /api/setup/sync-seed";
const LOGIN = "POST /api/login/sync";
const PUSH = "PUT /api/sync/update";
/** What a desktop app calls to sync. A sync address reaches nothing else of the user's Trilium. */
const SYNC_ROUTES = new Set([
    "GET /api/setup/status", SEED, LOGIN, PUSH,
    "GET /api/sync/check", "GET /api/sync/changed", "POST /api/sync/blob-sizes", "POST /api/sync/finished",
    "POST /api/sync/converged", "POST /api/sync/check-entity-changes"
]);
const SYNC_ROUTE_PATTERNS = [/^(GET|PUT) \/api\/sync\/blobs\/[^/]+$/, /^POST \/api\/sync\/queue-sector\/[^/]+\/[^/]+$/];

export function isSyncRoute(route: string): boolean {
    return SYNC_ROUTES.has(route) || SYNC_ROUTE_PATTERNS.some((pattern) => pattern.test(route));
}

export interface DesktopSyncOptions {
    db: GatewayDb;
    instances: InstanceManager;
    limiter: RateLimiter;
    /** Whether the owner lets people sync desktop apps. */
    isAllowed: () => boolean;
    /** Called when a desktop app sends changes, which counts as using the notes. */
    onPush: (userId: number) => void;
}

/**
 * Lets the desktop apps of a person sync with their Trilium, without the sign-in of the gateway. Each has a
 * connection of its own, with two secrets: the token in its address, which says whose Trilium it is, and a
 * setup password, which works until the first sync. The app then signs in with the secret of the notes,
 * which their Trilium checks, so an address that leaks, for instance through the log of a proxy, opens nothing.
 */
export class DesktopSync {
    private readonly options: DesktopSyncOptions;

    constructor(options: DesktopSyncOptions) {
        this.options = options;
    }

    /** Creates a connection. Its secrets are not stored, so they can't be shown again. */
    async connect(user: User, name: string): Promise<{ connection: SyncConnection; token: string; password: string }> {
        const password = newSetupPassword();
        return { ...this.options.db.createSyncConnection(user.id, name, await hashPassword(password), SETUP_TTL_MS), password };
    }

    /** Answers a request to a sync address. `req.url` is what follows the token. */
    async handle(req: IncomingMessage, res: ServerResponse, token: string, ip: string) {
        const { db, instances } = this.options;
        const connection = db.getSyncConnection(token);
        const user = connection && db.getUser(connection.user_id);
        // The desktop app shows the first 100 characters of an answer.
        if (!connection || !user) return refuse(res, 403, "This sync address is not valid any more. Get a new one in TriliumPlus, Account and security.");
        if (user.status !== "active") return refuse(res, 403, "This TriliumPlus account is disabled.");
        if (!this.options.isAllowed()) return refuse(res, 403, "The administrator of TriliumPlus turned off sync with desktop apps.");

        const route = `${req.method} ${(req.url ?? "").split("?")[0]}`;
        if (!isSyncRoute(route)) return refuse(res, 404, "This TriliumPlus address is only for syncing the Trilium desktop app.");
        if (route === SEED && !(await this.checkSetupPassword(req, res, connection, user, ip))) return;

        let address;
        try {
            address = await instances.ensure(user.id);
        } catch (error) {
            console.error(`[gateway] notes for user ${user.id} failed to start:`, error);
            return refuse(res, 503, "Your notes could not be started. Trilium tries again by itself.");
        }
        proxyHttp(req, res, address, () => instances.touch(user.id), {
            headers: { [SYNC_HEADER]: "1" },
            onResponse: (status) => {
                if (status >= 300) return;
                if (route === PUSH) this.options.onPush(user.id);
                if (route !== LOGIN) return;
                if (connection.connected_at === null) db.audit("desktop-connected", user, user, ip, connection.name);
                db.markSynced(connection.id, ip);
            }
        });
    }

    /** The app sends the password the way it does for any Trilium server. */
    private async checkSetupPassword(req: IncomingMessage, res: ServerResponse, connection: SyncConnection, user: User, ip: string): Promise<boolean> {
        const { db, limiter } = this.options;
        const account = `sync:${connection.id}`;
        if (limiter.blocked(ip, account)) {
            refuse(res, 429, "Too many attempts. Wait 15 minutes, then try again.");
            return false;
        }
        const credentials = Buffer.from(String(req.headers["trilium-cred"] ?? ""), "base64").toString();
        if (await verifyPassword(credentials.slice(credentials.indexOf(":") + 1).trim(), db.getSetupHash(connection.id))) return true;
        limiter.fail(ip, account);
        db.audit("desktop-setup-failed", null, user, ip, connection.name);
        // The setup screen of Trilium knows this text and marks the password field.
        refuse(res, 401, "Incorrect password");
        return false;
    }
}

function refuse(res: ServerResponse, status: number, message: string) {
    // Reads what is left of an upload, so that the app gets the answer.
    res.req.resume();
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(message);
}

/** Four groups of five characters that can't be mistaken for one another: 98 bits. */
function newSetupPassword(): string {
    const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
    return Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join("")).join("-");
}
