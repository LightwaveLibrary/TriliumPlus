import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

import { type InstanceAddress, TOKEN_HEADER } from "./instances.ts";

/** Cookies the gateway owns; they never reach a user's Trilium. */
export const GATEWAY_COOKIE_PREFIX = "tplus_";

const HOP_BY_HOP = new Set([
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"
]);

export function stripGatewayCookies(cookieHeader: string | undefined): string | undefined {
    if (!cookieHeader) return undefined;
    const kept = cookieHeader.split(";").map((part) => part.trim()).filter((part) => part && !part.startsWith(GATEWAY_COOKIE_PREFIX));
    return kept.length ? kept.join("; ") : undefined;
}

export function clientIp(req: IncomingMessage): string {
    return req.socket.remoteAddress ?? "";
}

export interface ProxyOptions {
    /** Headers of the gateway itself. Those of the client that start with `x-triliumplus-` are dropped. */
    headers?: http.OutgoingHttpHeaders;
    onResponse?: (status: number) => void;
}

function forwardedHeaders(req: IncomingMessage, keepUpgrade: boolean, token: string): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (!keepUpgrade && HOP_BY_HOP.has(name)) continue;
        if (name === "cookie" || name.startsWith("x-triliumplus-")) continue;
        headers[name] = value;
    }
    const cookie = stripGatewayCookies(req.headers.cookie);
    if (cookie) headers.cookie = cookie;
    headers[TOKEN_HEADER] = token;

    // The gateway is the only client of the instance: forward who really asked, as one trusted hop.
    const priorFor = req.headers["x-forwarded-for"];
    const ip = clientIp(req);
    headers["x-forwarded-for"] = priorFor ? `${priorFor}, ${ip}` : ip;
    headers["x-forwarded-proto"] = req.headers["x-forwarded-proto"] ?? ((req.socket as { encrypted?: boolean }).encrypted ? "https" : "http");
    headers["x-forwarded-host"] = req.headers["x-forwarded-host"] ?? req.headers.host ?? "";
    return headers;
}

export function proxyHttp(req: IncomingMessage, res: ServerResponse, { port, token }: InstanceAddress, onActivity: () => void, { headers: ownHeaders, onResponse }: ProxyOptions = {}) {
    const upstream = http.request({
        host: "127.0.0.1",
        port,
        method: req.method,
        path: req.url,
        headers: { ...forwardedHeaders(req, false, token), ...ownHeaders }
    }, (upstreamRes) => {
        const headers: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
            if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
        }
        onResponse?.(upstreamRes.statusCode ?? 502);
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, headers);
        upstreamRes.on("data", onActivity);
        upstreamRes.pipe(res);
    });
    upstream.on("error", (error) => {
        if (!res.headersSent) {
            res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
            res.end("Your notes are starting or restarting. Reload the page in a few seconds.");
        } else {
            res.destroy(error);
        }
    });
    req.on("data", onActivity);
    req.pipe(upstream);
}

/** Forwards a WebSocket upgrade (Trilium's live updates) once the caller has checked the session. */
export function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, { port, token }: InstanceAddress, onActivity: () => void, onClose: () => void) {
    const upstream = net.connect(port, "127.0.0.1", () => {
        const headers = forwardedHeaders(req, true, token);
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (const [name, value] of Object.entries(headers)) {
            for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
        }
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
    });
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        socket.destroy();
        upstream.destroy();
        onClose();
    };
    upstream.on("data", onActivity);
    socket.on("data", onActivity);
    upstream.on("error", close);
    socket.on("error", close);
    upstream.on("close", close);
    socket.on("close", close);
}
