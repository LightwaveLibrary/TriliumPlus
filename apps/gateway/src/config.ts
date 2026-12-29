import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface GatewayConfig {
    /** Port the gateway listens on; Virtualmin's reverse proxy points here. */
    port: number;
    host: string;
    /** Holds gateway.db and one folder per user under users/. */
    dataDir: string;
    /** The built Trilium server entry (apps/server/dist/main.mjs) started once per user. */
    triliumMain: string;
    /** The program that confines each user's Trilium to its own folder, built from `sandbox/sandbox.c`. */
    sandboxHelper: string;
    /** Minutes without any request or WebSocket traffic before a user's Trilium is stopped. */
    idleMinutes: number;
    /** Public address used in invite and reset links, e.g. https://notes.example.org. Optional. */
    publicUrl: string | undefined;
    /** Whether cookies carry the Secure flag. Defaults to true when publicUrl is https. */
    secureCookies: boolean;
    /** Seconds to wait for a user's Trilium to answer after starting it. */
    instanceStartTimeoutSeconds: number;
    /** Most accounts allowed, counting disabled accounts and pending invites. 0 means no limit. */
    maxUsers: number;
    /** Trilium settings passed from the gateway's environment to every user's Trilium. */
    instanceEnv: Record<string, string>;
    /** The TriliumPlus version, which release tags carry as `plus-v<version>`. */
    version: string | undefined;
    /** The version of the Trilium server that `triliumMain` belongs to. */
    triliumVersion: string | undefined;
}

/**
 * Trilium settings that the gateway passes on to every user's Trilium when its own environment sets them.
 * When they are not set, each user's `users/<id>/config.ini` decides, and Trilium's default is off.
 */
export const INSTANCE_ENV = ["TRILIUM_SECURITY_BACKEND_SCRIPTING_ENABLED", "TRILIUM_SECURITY_SQL_CONSOLE_ENABLED"];

export const DEFAULT_MAX_USERS = 50;

function maxUsers(value: string | undefined): number {
    const trimmed = value?.trim();
    if (!trimmed) return DEFAULT_MAX_USERS;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_USERS;
}

const here = path.dirname(fileURLToPath(import.meta.url));

function defaultTriliumMain(): string {
    const candidates = [
        path.resolve(here, "../../server/dist/main.mjs"),
        "/usr/src/app/main.mjs"
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

/** Reads the version from a package.json, or returns nothing if the file is missing or has none. */
function packageVersion(file: string): string | undefined {
    try {
        const { version } = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
        return typeof version === "string" ? version : undefined;
    } catch {
        return undefined;
    }
}

function int(value: string | undefined, fallback: number): number {
    const parsed = Number.parseInt(value ?? "", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
    const publicUrl = env.PUBLIC_URL?.trim().replace(/\/+$/, "") || undefined;
    const secureDefault = publicUrl?.startsWith("https://") ?? false;
    const triliumMain = path.resolve(env.TRILIUM_SERVER_MAIN?.trim() || defaultTriliumMain());
    const secureEnv = env.COOKIE_SECURE?.trim().toLowerCase();

    return {
        port: int(env.PORT, 8080),
        host: env.HOST?.trim() || "0.0.0.0",
        dataDir: path.resolve(env.DATA_DIR?.trim() || "data"),
        triliumMain,
        sandboxHelper: path.resolve(env.SANDBOX_HELPER?.trim() || path.join(here, "../sandbox/triliumplus-sandbox")),
        idleMinutes: int(env.IDLE_MINUTES, 30),
        publicUrl,
        secureCookies: secureEnv ? secureEnv === "true" || secureEnv === "1" : secureDefault,
        instanceStartTimeoutSeconds: int(env.INSTANCE_START_TIMEOUT, 90),
        maxUsers: maxUsers(env.MAX_USERS),
        instanceEnv: Object.fromEntries(INSTANCE_ENV.flatMap((name) => {
            const value = env[name]?.trim();
            return value ? [[name, value]] : [];
        })),
        version: packageVersion(path.join(here, "../package.json")),
        // The build output has no package.json; the server's own is one folder above it, also in the image.
        triliumVersion: packageVersion(path.join(path.dirname(triliumMain), "../package.json"))
    };
}
