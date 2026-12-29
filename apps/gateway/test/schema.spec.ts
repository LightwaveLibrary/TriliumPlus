import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayDb } from "../src/db.ts";
import { upgradeSchema } from "../src/schema.ts";

let dataDir: string;
let backups: string;

beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), "tplus-schema-"));
    backups = path.join(dataDir, "backups");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
});

/** The `users` and `sessions` tables of the first release, with an account in them. */
const FIRST_RELEASE = `
CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
);
CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
);
INSERT INTO users VALUES (7, 'ana@example.org', 'Ana', 'owner', 'active', 'hash', 1000, 2000);
INSERT INTO sessions VALUES ('s1', 7, 'c', 1000, 2000, 9999999999999, '127.0.0.1', 'Browser');
`;

describe("upgrading a database", () => {
    it("brings a database of the first release up to date with everything in it, after copying it", () => {
        const old = new Database(path.join(dataDir, "gateway.db"));
        old.exec(FIRST_RELEASE);
        old.close();

        const gateway = new GatewayDb(dataDir);
        expect(gateway.getUser(7)).toEqual({
            id: 7, email: "ana@example.org", name: "Ana", role: "owner", status: "active", password_hash: "hash",
            created_at: 1000, last_login_at: 2000, last_active_at: null, is_listed: 1, is_emailed_changes: 1, is_scripting: 0
        });
        expect(gateway.listSessions(7)).toMatchObject([ { id_hash: "s1", csrf: "c", stage: "full", mfa_failures: 0 } ]);
        // The new columns keep their checks.
        expect(() => gateway.db.exec("UPDATE users SET is_listed = 2")).toThrow("CHECK");
        gateway.close();

        const [ file, ...others ] = readdirSync(backups);
        expect(others).toEqual([]);
        const copy = new Database(path.join(backups, file), { readonly: true });
        expect(copy.prepare("SELECT * FROM users").all()).toEqual([
            { id: 7, email: "ana@example.org", name: "Ana", role: "owner", status: "active", password_hash: "hash", created_at: 1000, last_login_at: 2000 }
        ]);
        copy.close();

        // Nothing is left to change at the next start.
        new GatewayDb(dataDir).close();
        expect(readdirSync(backups)).toHaveLength(1);
    });

    it("makes no copy of a new database, and leaves alone what it doesn't know", () => {
        const db = new Database(":memory:");
        upgradeSchema(db, "CREATE TABLE a (x TEXT);", dataDir, "test");
        expect(existsSync(backups)).toBe(false);

        // A later version added a column and a table before somebody went back to this one.
        db.exec("ALTER TABLE a ADD COLUMN later TEXT; CREATE TABLE b (y TEXT); INSERT INTO a VALUES ('1', '2'); INSERT INTO b VALUES ('3');");
        upgradeSchema(db, "CREATE TABLE a (x TEXT);", dataDir, "test");
        expect(existsSync(backups)).toBe(false);
        upgradeSchema(db, "CREATE TABLE a (x TEXT, z TEXT DEFAULT 'q'); CREATE INDEX a_z ON a(z);", dataDir, "test");
        expect(db.prepare("SELECT * FROM a").all()).toEqual([ { x: "1", later: "2", z: "q" } ]);
        expect(db.prepare("SELECT * FROM b").all()).toEqual([ { y: "3" } ]);
        expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'a_z'").get()).toBeTruthy();
        db.close();
    });

    it("changes nothing when a step fails or no copy can be made", () => {
        const db = new Database(":memory:");
        db.exec("CREATE TABLE a (x TEXT); INSERT INTO a VALUES ('1');");
        // SQLite refuses a NOT NULL column without a default, after the first column was added.
        expect(() => upgradeSchema(db, "CREATE TABLE a (x TEXT, y TEXT, z TEXT NOT NULL);", dataDir, "test")).toThrow("left as it was. A copy is in");
        expect(db.prepare("SELECT * FROM a").all()).toEqual([ { x: "1" } ]);

        rmSync(backups, { recursive: true });
        writeFileSync(backups, "not a folder");
        expect(() => upgradeSchema(db, "CREATE TABLE a (x TEXT, y TEXT);", dataDir, "test")).toThrow("left as it was.");
        expect(db.prepare("SELECT * FROM a").all()).toEqual([ { x: "1" } ]);
        db.close();
    });

    it("keeps the newest three copies of each database", () => {
        vi.useFakeTimers();
        const db = new Database(":memory:");
        db.exec("CREATE TABLE a (c0 TEXT);");
        let columns = "c0 TEXT";
        for (let i = 1; i <= 5; i++) {
            vi.setSystemTime(new Date(Date.UTC(2026, 0, i)));
            columns += `, c${i} TEXT`;
            upgradeSchema(db, `CREATE TABLE a (${columns});`, dataDir, "test");
        }
        vi.useRealTimers();
        db.close();
        expect(readdirSync(backups).map((file) => file.slice(0, 15))).toEqual([ "test-2026-01-03", "test-2026-01-04", "test-2026-01-05" ]);
    });
});
