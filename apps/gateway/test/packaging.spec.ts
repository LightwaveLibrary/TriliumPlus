import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (file: string) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
const source = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("container and Virtualmin packaging", () => {
    it("installs the same runtime dependencies in the image as in development", () => {
        expect(json("container/package.json").dependencies).toEqual(json("package.json").dependencies);
        const lock = json("container/package-lock.json");
        for (const [name, version] of Object.entries(json("package.json").dependencies)) {
            expect(lock.packages[`node_modules/${name}`]?.version, name).toBe(version);
        }
    });

    it("carries one version in the package, the image and the recipe", () => {
        const { version } = json("package.json");
        const lock = json("container/package-lock.json");
        expect(json("container/package.json").version).toBe(version);
        expect(lock.version).toBe(version);
        expect(lock.packages[""].version).toBe(version);
        expect(json("virtualmin/triliumplus.json").version).toBe(version);
    });

    it("puts Trilium's package.json where the gateway reads the Trilium version", () => {
        const containerfile = source("Containerfile");
        const main = /TRILIUM_SERVER_MAIN=(\S+)/.exec(containerfile)?.[1] ?? "";
        const packageFile = path.posix.join(path.posix.dirname(main), "../package.json");
        expect(containerfile).toContain(`COPY apps/server/package.json ${packageFile}\n`);

        const { triliumVersion } = loadConfig({ TRILIUM_SERVER_MAIN: path.join(root, "../server/dist/main.mjs") });
        expect(triliumVersion).toBe(json("../server/package.json").version);
    });

    it("gives the recipe only settings the gateway reads", () => {
        const recipe = json("virtualmin/triliumplus.json");
        const app = recipe.variants[0].components[0];
        const code = ["config.ts", "app.ts", "mailer.ts", "secrets.ts"].map((f) => source(`src/${f}`)).join("\n");
        for (const env of app.envs as string[]) {
            const name = env.split("=")[0];
            expect(code, name).toContain(name);
        }
        // Every placeholder is either Virtualmin's own, a declared secret or the initial-login email.
        const known = new Set(["url", "secure_cookie", "smtp_address", "smtp_port", "smtp_username", "smtp_password",
            "smtp_from", "smtp_starttls", "smtp_force_tls", recipe.initial_login.email_key, ...recipe.secrets]);
        for (const [, name] of JSON.stringify(recipe).matchAll(/\{\{(\w+)\}\}/g)) expect(known, name).toContain(name);
        expect(recipe.secrets).toContain(recipe.initial_login.password_key);
        expect(recipe.initial_login.password_min_length).toBeGreaterThanOrEqual(12);
        expect(app.ready).toEqual(["node", "/app/gateway/src/healthcheck.ts"]);
    });

    it("puts the isolation helper where the gateway looks for it", () => {
        const helper = path.relative(path.join(root, "../.."), loadConfig({}).sandboxHelper);
        expect(helper).toBe("apps/gateway/sandbox/triliumplus-sandbox");
        expect(source("Containerfile")).toContain(" /app/gateway/sandbox/triliumplus-sandbox\n");
    });

    it("keeps the Virtualmin data volume where the image stores its data", () => {
        const app = json("virtualmin/triliumplus.json").variants[0].components[0];
        const containerfile = source("Containerfile");
        expect(app.volumes).toEqual([["data", "/data", "1000:1000"]]);
        expect(containerfile).toContain("DATA_DIR=/data");
        expect(containerfile).toContain("USER node");
    });
});
