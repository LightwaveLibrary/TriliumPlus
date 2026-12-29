import { createHmac } from "crypto";
import express from "express";
import { createServer } from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import { guardUpgrades, instanceGuard } from "./instance_guard.js";

const TOKEN = "a-token-of-the-gateway";

async function listen() {
    const app = express().use(instanceGuard).get("/", (_req, res) => { res.send("notes"); });
    const server = createServer(app);
    const sockets = new WebSocketServer({ server });
    guardUpgrades(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const get = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/`, { headers });
    const connect = (headers: Record<string, string>) => new Promise<boolean>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
        socket.on("open", () => { socket.terminate(); resolve(true); });
        socket.on("error", () => resolve(false));
    });
    const close = () => { sockets.close(); server.closeAllConnections(); server.close(); };
    return { get, connect, close };
}

describe("instanceGuard", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("answers only the gateway", async () => {
        vi.stubEnv("TRILIUMPLUS_INSTANCE_TOKEN", TOKEN);
        const { get, connect, close } = await listen();

        expect((await get({})).status).toBe(403);
        expect((await get({ "x-triliumplus-token": "a-wrong-token-of-another" })).status).toBe(403);
        expect(await (await get({ "x-triliumplus-token": TOKEN })).text()).toBe("notes");
        expect(await (await get({ "x-triliumplus-challenge": "nonce" })).json())
            .toEqual({ proof: createHmac("sha256", TOKEN).update("nonce").digest("base64url") });
        expect(await connect({})).toBe(false);
        expect(await connect({ "x-triliumplus-token": TOKEN })).toBe(true);
        close();
    });

    it("answers everyone without a gateway", async () => {
        vi.stubEnv("TRILIUMPLUS_INSTANCE_TOKEN", "");
        const { get, connect, close } = await listen();
        expect(await (await get({ "x-triliumplus-challenge": "nonce" })).text()).toBe("notes");
        expect(await connect({})).toBe(true);
        close();
    });
});
