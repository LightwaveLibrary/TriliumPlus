import { createHmac, timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response } from "express";
import type { IncomingHttpHeaders, Server } from "http";
import type { Duplex } from "stream";

/** The headers that the TriliumPlus gateway (`apps/gateway/src/instances.ts`) sends. */
const TOKEN_HEADER = "x-triliumplus-token";
const SYNC_HEADER = "x-triliumplus-sync";
const CHALLENGE_HEADER = "x-triliumplus-challenge";

/** Whether a TriliumPlus gateway runs this Trilium for one of several people. */
export function isBehindGateway() {
    return !!getToken();
}

/**
 * Whether the request came through the sync address of a desktop app, and not from a browser that is signed
 * in to the gateway. The gateway has checked the address, and the setup password of a request for the seed.
 */
export function isFromSyncAddress(req: Pick<Request, "headers">) {
    return isBehindGateway() && req.headers[SYNC_HEADER] === "1";
}

/**
 * Answers only the gateway. Behind it Trilium has no login, and the scripts of the other people on the
 * server can connect to this port. The gateway checks this Trilium first, by a challenge that only
 * somebody who knows the token can answer.
 */
export function instanceGuard(req: Request, res: Response, next: NextFunction) {
    const token = getToken();
    if (!token) {
        next();
        return;
    }
    const challenge = req.headers[CHALLENGE_HEADER];
    if (typeof challenge === "string") {
        const proof = createHmac("sha256", token).update(challenge).digest("base64url");
        res.json({ proof });
    } else if (isFromGateway(req.headers, token)) {
        next();
    } else {
        res.status(403).type("text/plain").send("Open TriliumPlus to use this Trilium.");
    }
}

/** Closes WebSocket connections that don't come from the gateway, before any other listener sees them. */
export function guardUpgrades(httpServer: Pick<Server, "prependListener">) {
    httpServer.prependListener("upgrade", (req, socket: Duplex) => {
        const token = getToken();
        if (token && !isFromGateway(req.headers, token)) {
            // The WebSocket server refuses a request without a key, whatever its other headers are.
            delete req.headers["sec-websocket-key"];
            socket.destroy();
        }
    });
}

function isFromGateway(headers: IncomingHttpHeaders, token: string) {
    const sent = Buffer.from(String(headers[TOKEN_HEADER]));
    const expected = Buffer.from(token);
    return sent.length === expected.length && timingSafeEqual(sent, expected);
}

function getToken() {
    return process.env.TRILIUMPLUS_INSTANCE_TOKEN;
}
