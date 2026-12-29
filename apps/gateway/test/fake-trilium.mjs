// Stands in for apps/server/dist/main.mjs in tests: the same setup API, and an echo of every other request.
import { createHmac } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const port = Number(process.env.TRILIUM_NETWORK_PORT);
const dataDir = process.env.TRILIUM_DATA_DIR ?? ".";
// Trilium's marker of a requested setup: it answers as not initialized, with its database in place.
const hasExistingData = existsSync(path.join(dataDir, "setup.json"));
let initialized = false;
const recordRun = (event) => appendFileSync(path.join(dataDir, "runs.txt"), `${event} ${process.pid}\n`);
recordRun("start");

const token = process.env.TRILIUMPLUS_INSTANCE_TOKEN ?? "";
const server = http.createServer((req, res) => {
    const challenge = req.headers["x-triliumplus-challenge"];
    if (challenge) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ proof: createHmac("sha256", token).update(challenge).digest("base64url") }));
    }
    if (req.headers["x-triliumplus-token"] !== token) {
        res.statusCode = 403;
        return res.end();
    }
    if (req.url === "/api/setup/status") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ isInitialized: initialized, hasExistingData: hasExistingData && !initialized }));
    }
    if (req.method === "POST" && req.url?.startsWith("/api/setup/")) {
        appendFileSync(path.join(dataDir, "setup-calls.txt"), `${req.url}\n`);
        initialized = true;
        res.statusCode = 204;
        return res.end();
    }
    res.setHeader("content-type", "application/json");
    // As Trilium answers a login with the secret of other notes.
    if (req.url === "/api/login/sync" && req.headers["x-fake-refuse"]) res.statusCode = 400;
    res.setHeader("set-cookie", "trilium.sid=from-instance; Path=/; HttpOnly");
    res.end(JSON.stringify({
        path: req.url,
        method: req.method,
        cookie: req.headers.cookie ?? null,
        forwardedFor: req.headers["x-forwarded-for"] ?? null,
        dataDir: process.env.TRILIUM_DATA_DIR,
        noAuth: process.env.TRILIUM_GENERAL_NOAUTHENTICATION,
        host: process.env.TRILIUM_NETWORK_HOST,
        scripting: process.env.TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED ?? null,
        sqlConsole: process.env.TRILIUM_SECURITY_SQL_CONSOLE_ENABLED ?? null,
        localNetwork: process.env.TRILIUM_NOTIFICATIONS_ALLOW_LOCAL_NETWORK_WEBHOOKS ?? null,
        updateCheck: process.env.TRILIUM_UPDATE_CHECK ?? null,
        collaborationUrl: process.env.TRILIUM_COLLABORATION_URL ?? null,
        collaborationToken: process.env.TRILIUM_COLLABORATION_TOKEN ?? null,
        sync: req.headers["x-triliumplus-sync"] ?? null,
        plusVersion: process.env.TRILIUMPLUS_VERSION ?? null
    }));
});

server.on("upgrade", (req, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (data) => socket.write(data));
});

server.listen(port, process.env.TRILIUM_NETWORK_HOST);
process.on("SIGTERM", () => server.close(() => setTimeout(() => {
    recordRun("stop");
    process.exit(0);
}, Number(process.env.FAKE_STOP_DELAY ?? 0))));
