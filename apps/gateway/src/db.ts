import Database, { type Database as DatabaseType } from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";

import { upgradeSchema } from "./schema.ts";

export type Role = "owner" | "admin" | "member";
export type UserStatus = "active" | "disabled";

export interface User {
    id: number;
    email: string;
    name: string;
    role: Role;
    status: UserStatus;
    password_hash: string;
    created_at: number;
    last_login_at: number | null;
    /** Last request or live-update traffic to their notes, saved at most once a minute. */
    last_active_at: number | null;
    /** 1 when others can find the person to invite them to a note, 0 when they chose not to be listed. */
    is_listed: 0 | 1;
    /** 1 when the person gets an email about what others changed in shared notes. */
    is_emailed_changes: 0 | 1;
    /** 1 when the person turned on backend scripts for their own notes. */
    is_scripting: 0 | 1;
}

export interface UserActivity {
    user_id: number;
    active_days_30: number;
    requests_30: number;
    sign_ins_30: number;
    failed_sign_ins_30: number;
}

export interface Session {
    id_hash: string;
    user_id: number;
    csrf: string;
    /** "full" once every sign-in step is done; "mfa" while a second factor is due; "enroll" while one must be set up. */
    stage: SessionStage;
    /** Wrong second-factor codes typed in this session. */
    mfa_failures: number;
    created_at: number;
    last_seen_at: number;
    expires_at: number;
    ip: string | null;
    user_agent: string | null;
}

export type SessionStage = "full" | "mfa" | "enroll";

export type TokenKind = "invite" | "reset";

export interface MfaState {
    user_id: number;
    totp_secret: string | null;
    totp_last_step: number | null;
    totp_enabled_at: number | null;
    email_enabled_at: number | null;
}

export interface Device {
    id_hash: string;
    user_id: number;
    user_agent: string | null;
    first_seen_at: number;
    last_seen_at: number;
    trusted_until: number | null;
}

export interface Token {
    id_hash: string;
    kind: TokenKind;
    email: string;
    role: Role;
    user_id: number | null;
    created_by: number | null;
    created_at: number;
    expires_at: number;
    used_at: number | null;
}

export interface AuditEntry {
    id: number;
    at: number;
    actor_id: number | null;
    actor_email: string | null;
    action: string;
    target_id: number | null;
    target_email: string | null;
    ip: string | null;
    detail: string | null;
}

export type ReviewStatus = "pending" | "approved" | "declined";

/** One version of a script that waits for an administrator, or that one decided about. */
export interface ScriptReview {
    id: number;
    user_id: number;
    /** What the script consists of, so that a changed script needs a new decision. */
    hash: string;
    /** Where it runs. */
    env: "backend" | "frontend";
    title: string;
    /** The code, as JSON of `ScriptSource[]`. */
    sources: string;
    /** What the check found, as JSON of `ScriptFinding[]`. */
    findings: string;
    status: ReviewStatus;
    requested_at: number;
    emailed_at: number | null;
    decided_at: number | null;
    decided_by: number | null;
}

/** The connection of one desktop app, which syncs with the notes of the person. */
export interface SyncConnection {
    id: number;
    user_id: number;
    /** What the person calls the computer. */
    name: string;
    created_at: number;
    /** Until when the setup password works, or null once the app has synced. */
    setup_expires_at: number | null;
    /** When the app first synced. */
    connected_at: number | null;
    /** The last time the app signed in to sync, which it does about once a minute. */
    last_sync_at: number | null;
    last_ip: string | null;
}

/** A new column or table goes only here: `upgradeSchema()` adds it to existing databases. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER,
    last_active_at INTEGER,
    is_listed INTEGER NOT NULL DEFAULT 1 CHECK (is_listed IN (0, 1)),
    is_emailed_changes INTEGER NOT NULL DEFAULT 1 CHECK (is_emailed_changes IN (0, 1)),
    is_scripting INTEGER NOT NULL DEFAULT 0 CHECK (is_scripting IN (0, 1))
);
CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'full',
    mfa_failures INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS mfa (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    totp_secret TEXT,
    totp_last_step INTEGER,
    totp_enabled_at INTEGER,
    email_enabled_at INTEGER
);
CREATE TABLE IF NOT EXISTS recovery_codes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at INTEGER,
    PRIMARY KEY (user_id, code_hash)
);
CREATE TABLE IF NOT EXISTS email_codes (
    session_hash TEXT NOT NULL,
    purpose TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_hash, purpose)
);
CREATE TABLE IF NOT EXISTS pending_totp (
    session_hash TEXT PRIMARY KEY,
    secret TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_agent TEXT,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    trusted_until INTEGER
);
CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
CREATE TABLE IF NOT EXISTS tokens (
    id_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('invite', 'reset')),
    email TEXT NOT NULL COLLATE NOCASE,
    role TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor_id INTEGER,
    actor_email TEXT,
    action TEXT NOT NULL,
    target_id INTEGER,
    target_email TEXT,
    ip TEXT,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
CREATE TABLE IF NOT EXISTS activity_days (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS script_reviews (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    env TEXT NOT NULL,
    title TEXT NOT NULL,
    sources TEXT NOT NULL,
    findings TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    requested_at INTEGER NOT NULL,
    emailed_at INTEGER,
    decided_at INTEGER,
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    UNIQUE (user_id, hash)
);
CREATE TABLE IF NOT EXISTS sync_connections (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    setup_hash TEXT,
    created_at INTEGER NOT NULL,
    setup_expires_at INTEGER,
    connected_at INTEGER,
    last_sync_at INTEGER,
    last_ip TEXT
);
CREATE INDEX IF NOT EXISTS sync_connections_user ON sync_connections(user_id);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
`;

/** Everything but the hashes. */
const SYNC_CONNECTION_COLUMNS = "id, user_id, name, created_at, setup_expires_at, connected_at, last_sync_at, last_ip";

export const AUDIT_RETENTION_DAYS = 90;
const DAY = 24 * 60 * 60 * 1000;

export function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

export function newToken(): string {
    return randomBytes(32).toString("base64url");
}

export class GatewayDb {
    readonly db: DatabaseType;

    constructor(dataDir: string) {
        mkdirSync(dataDir, { recursive: true });
        this.db = new Database(path.join(dataDir, "gateway.db"));
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("foreign_keys = ON");
        upgradeSchema(this.db, SCHEMA, dataDir, "gateway");
    }

    close() {
        this.db.close();
    }

    // Settings

    getSetting(key: string): string | undefined {
        const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
        return row?.value;
    }

    setSetting(key: string, value: string) {
        this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    }

    // Users

    countUsers(): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
    }

    listUsers(): User[] {
        return this.db.prepare("SELECT * FROM users ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, email").all() as User[];
    }

    getUser(id: number): User | undefined {
        return this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as User | undefined;
    }

    getUserByEmail(email: string): User | undefined {
        return this.db.prepare("SELECT * FROM users WHERE email = ?").get(email.trim()) as User | undefined;
    }

    createUser(email: string, name: string, role: Role, passwordHash: string): User {
        const info = this.db.prepare("INSERT INTO users (email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)")
            .run(email.trim(), name.trim(), role, passwordHash, Date.now());
        return this.getUser(Number(info.lastInsertRowid))!;
    }

    setUserStatus(id: number, status: UserStatus) {
        this.db.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, id);
    }

    setUserRole(id: number, role: Role) {
        this.db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
    }

    setUserName(id: number, name: string) {
        this.db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name.trim(), id);
    }

    setUserListed(id: number, isListed: boolean) {
        this.db.prepare("UPDATE users SET is_listed = ? WHERE id = ?").run(isListed ? 1 : 0, id);
    }

    setEmailedChanges(id: number, isEmailed: boolean) {
        this.db.prepare("UPDATE users SET is_emailed_changes = ? WHERE id = ?").run(isEmailed ? 1 : 0, id);
    }

    setScripting(id: number, isScripting: boolean) {
        this.db.prepare("UPDATE users SET is_scripting = ? WHERE id = ?").run(isScripting ? 1 : 0, id);
    }

    setPasswordHash(id: number, hash: string) {
        this.db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, id);
    }

    markLogin(id: number) {
        this.db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(Date.now(), id);
    }

    deleteUser(id: number) {
        this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
    }

    // Sessions

    createSession(userId: number, maxAgeMs: number, ip: string | null, userAgent: string | null, stage: SessionStage = "full"): { token: string; session: Session } {
        const token = newToken();
        const now = Date.now();
        const session: Session = {
            id_hash: hashToken(token),
            user_id: userId,
            csrf: newToken(),
            stage,
            mfa_failures: 0,
            created_at: now,
            last_seen_at: now,
            expires_at: now + maxAgeMs,
            ip,
            user_agent: userAgent ? userAgent.slice(0, 300) : null
        };
        this.db.prepare(`INSERT INTO sessions (id_hash, user_id, csrf, stage, mfa_failures, created_at, last_seen_at, expires_at, ip, user_agent)
            VALUES (@id_hash, @user_id, @csrf, @stage, @mfa_failures, @created_at, @last_seen_at, @expires_at, @ip, @user_agent)`).run(session);
        return { token, session };
    }

    getSession(token: string): Session | undefined {
        const session = this.db.prepare("SELECT * FROM sessions WHERE id_hash = ?").get(hashToken(token)) as Session | undefined;
        if (session && session.expires_at <= Date.now()) {
            this.deleteSessionByHash(session.id_hash);
            return undefined;
        }
        return session;
    }

    touchSession(idHash: string) {
        this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").run(Date.now(), idHash);
    }

    listSessions(userId: number): Session[] {
        return this.db.prepare("SELECT * FROM sessions WHERE user_id = ? AND stage = 'full' AND expires_at > ? ORDER BY last_seen_at DESC").all(userId, Date.now()) as Session[];
    }

    countMfaFailure(idHash: string): number {
        this.db.prepare("UPDATE sessions SET mfa_failures = mfa_failures + 1 WHERE id_hash = ?").run(idHash);
        return (this.db.prepare("SELECT mfa_failures FROM sessions WHERE id_hash = ?").get(idHash) as { mfa_failures: number } | undefined)?.mfa_failures ?? Infinity;
    }

    deleteSessionByHash(idHash: string) {
        this.db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(idHash);
    }

    deleteSessionsForUser(userId: number, exceptHash?: string) {
        this.db.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash IS NOT ?").run(userId, exceptHash ?? null);
    }

    // Invite and reset tokens

    createToken(kind: TokenKind, email: string, role: Role, userId: number | null, createdBy: number | null, ttlMs: number): string {
        const token = newToken();
        const now = Date.now();
        if (kind === "invite") {
            // A new invite replaces any earlier unused one for the same address.
            this.db.prepare("DELETE FROM tokens WHERE kind = 'invite' AND email = ? AND used_at IS NULL").run(email.trim());
        } else if (userId !== null) {
            this.db.prepare("DELETE FROM tokens WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL").run(userId);
        }
        this.db.prepare(`INSERT INTO tokens (id_hash, kind, email, role, user_id, created_by, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(hashToken(token), kind, email.trim(), role, userId, createdBy, now, now + ttlMs);
        return token;
    }

    getUsableToken(kind: TokenKind, token: string): Token | undefined {
        const row = this.db.prepare("SELECT * FROM tokens WHERE id_hash = ? AND kind = ?").get(hashToken(token), kind) as Token | undefined;
        if (!row || row.used_at !== null || row.expires_at <= Date.now()) return undefined;
        return row;
    }

    useToken(idHash: string): boolean {
        return this.db.prepare("UPDATE tokens SET used_at = ? WHERE id_hash = ? AND used_at IS NULL").run(Date.now(), idHash).changes === 1;
    }

    listPendingInvites(): Token[] {
        return this.db.prepare("SELECT * FROM tokens WHERE kind = 'invite' AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC").all(Date.now()) as Token[];
    }

    revokeToken(idHash: string) {
        this.db.prepare("DELETE FROM tokens WHERE id_hash = ?").run(idHash);
    }

    // Second factors

    getMfa(userId: number): MfaState {
        return (this.db.prepare("SELECT * FROM mfa WHERE user_id = ?").get(userId) as MfaState | undefined)
            ?? { user_id: userId, totp_secret: null, totp_last_step: null, totp_enabled_at: null, email_enabled_at: null };
    }

    private upsertMfa(userId: number) {
        this.db.prepare("INSERT INTO mfa (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING").run(userId);
    }

    setTotp(userId: number, sealedSecret: string | null, step: number | null) {
        this.upsertMfa(userId);
        this.db.prepare("UPDATE mfa SET totp_secret = ?, totp_last_step = ?, totp_enabled_at = ? WHERE user_id = ?")
            .run(sealedSecret, step, sealedSecret ? Date.now() : null, userId);
    }

    /** Records the step a code was used for; false when that step (or a later one) was already used. */
    useTotpStep(userId: number, step: number): boolean {
        return this.db.prepare("UPDATE mfa SET totp_last_step = ? WHERE user_id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)").run(step, userId, step).changes === 1;
    }

    setEmailMfa(userId: number, enabled: boolean) {
        this.upsertMfa(userId);
        this.db.prepare("UPDATE mfa SET email_enabled_at = ? WHERE user_id = ?").run(enabled ? Date.now() : null, userId);
    }

    resetMfa(userId: number) {
        this.db.prepare("DELETE FROM mfa WHERE user_id = ?").run(userId);
        this.db.prepare("DELETE FROM recovery_codes WHERE user_id = ?").run(userId);
        this.db.prepare("UPDATE devices SET trusted_until = NULL WHERE user_id = ?").run(userId);
    }

    replaceRecoveryCodes(userId: number, codeHashes: string[]) {
        this.db.transaction(() => {
            this.db.prepare("DELETE FROM recovery_codes WHERE user_id = ?").run(userId);
            const insert = this.db.prepare("INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)");
            for (const hash of codeHashes) insert.run(userId, hash);
        })();
    }

    useRecoveryCode(userId: number, codeHash: string): boolean {
        return this.db.prepare("UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL").run(Date.now(), userId, codeHash).changes === 1;
    }

    recoveryCodesLeft(userId: number): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL").get(userId) as { n: number }).n;
    }

    setEmailCode(sessionHash: string, purpose: string, userId: number, codeHash: string, ttlMs: number) {
        const now = Date.now();
        this.db.prepare(`INSERT INTO email_codes (session_hash, purpose, user_id, code_hash, created_at, expires_at, attempts) VALUES (?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(session_hash, purpose) DO UPDATE SET code_hash = excluded.code_hash, created_at = excluded.created_at, expires_at = excluded.expires_at, attempts = 0`)
            .run(sessionHash, purpose, userId, codeHash, now, now + ttlMs);
    }

    getEmailCode(sessionHash: string, purpose: string): { code_hash: string; created_at: number; expires_at: number; attempts: number } | undefined {
        return this.db.prepare("SELECT code_hash, created_at, expires_at, attempts FROM email_codes WHERE session_hash = ? AND purpose = ?").get(sessionHash, purpose) as never;
    }

    countEmailCodeAttempt(sessionHash: string, purpose: string) {
        this.db.prepare("UPDATE email_codes SET attempts = attempts + 1 WHERE session_hash = ? AND purpose = ?").run(sessionHash, purpose);
    }

    deleteEmailCode(sessionHash: string, purpose: string) {
        this.db.prepare("DELETE FROM email_codes WHERE session_hash = ? AND purpose = ?").run(sessionHash, purpose);
    }

    /** Email codes sent to a user in the last hour, for the sending limit. */
    emailCodesSentSince(userId: number, since: number): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE target_id = ? AND action = 'email-code-sent' AND at > ?").get(userId, since) as { n: number }).n;
    }

    setPendingTotp(sessionHash: string, sealedSecret: string) {
        this.db.prepare("INSERT INTO pending_totp (session_hash, secret, created_at) VALUES (?, ?, ?) ON CONFLICT(session_hash) DO UPDATE SET secret = excluded.secret, created_at = excluded.created_at")
            .run(sessionHash, sealedSecret, Date.now());
    }

    getPendingTotp(sessionHash: string): string | undefined {
        return (this.db.prepare("SELECT secret FROM pending_totp WHERE session_hash = ? AND created_at > ?").get(sessionHash, Date.now() - 30 * 60_000) as { secret: string } | undefined)?.secret;
    }

    deletePendingTotp(sessionHash: string) {
        this.db.prepare("DELETE FROM pending_totp WHERE session_hash = ?").run(sessionHash);
    }

    /** Replaces a session with a fresh one at a new stage, so a token seen before sign-in finished is worthless after. */
    promoteSession(oldHash: string, stage: SessionStage, maxAgeMs: number): { token: string; session: Session } | undefined {
        const old = this.db.prepare("SELECT * FROM sessions WHERE id_hash = ?").get(oldHash) as Session | undefined;
        if (!old) return undefined;
        this.deleteSessionByHash(oldHash);
        this.db.prepare("DELETE FROM email_codes WHERE session_hash = ?").run(oldHash);
        this.db.prepare("DELETE FROM pending_totp WHERE session_hash = ?").run(oldHash);
        return this.createSession(old.user_id, maxAgeMs, old.ip, old.user_agent, stage);
    }

    // Devices

    getDevice(token: string, userId: number): Device | undefined {
        return this.db.prepare("SELECT * FROM devices WHERE id_hash = ? AND user_id = ?").get(hashToken(token), userId) as Device | undefined;
    }

    /** Records a browser the user signed in from; returns its token when it is new. */
    seeDevice(token: string | undefined, userId: number, userAgent: string | null): { token: string; isNew: boolean } {
        const now = Date.now();
        if (token && this.getDevice(token, userId)) {
            this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id_hash = ?").run(now, hashToken(token));
            return { token, isNew: false };
        }
        const fresh = newToken();
        this.db.prepare("INSERT INTO devices (id_hash, user_id, user_agent, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
            .run(hashToken(fresh), userId, userAgent ? userAgent.slice(0, 300) : null, now, now);
        return { token: fresh, isNew: true };
    }

    trustDevice(token: string, userId: number, untilMs: number) {
        this.db.prepare("UPDATE devices SET trusted_until = ? WHERE id_hash = ? AND user_id = ?").run(untilMs, hashToken(token), userId);
    }

    isTrustedDevice(token: string | undefined, userId: number): boolean {
        if (!token) return false;
        const device = this.getDevice(token, userId);
        return !!device?.trusted_until && device.trusted_until > Date.now();
    }

    countTrustedDevices(userId: number): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND trusted_until > ?").get(userId, Date.now()) as { n: number }).n;
    }

    forgetTrustedDevices(userId: number) {
        this.db.prepare("UPDATE devices SET trusted_until = NULL WHERE user_id = ?").run(userId);
    }

    // Usage

    /** Adds request counts per user for one UTC day and moves each user's last-active time forward. */
    recordActivity(hits: Map<number, { requests: number; lastAt: number }>) {
        const addDay = this.db.prepare(`INSERT INTO activity_days (user_id, day, requests) VALUES (?, ?, ?)
            ON CONFLICT(user_id, day) DO UPDATE SET requests = requests + excluded.requests`);
        const setActive = this.db.prepare("UPDATE users SET last_active_at = MAX(COALESCE(last_active_at, 0), ?) WHERE id = ?");
        this.db.transaction(() => {
            for (const [userId, { requests, lastAt }] of hits) {
                if (!this.getUser(userId)) continue;
                addDay.run(userId, new Date(lastAt).toISOString().slice(0, 10), requests);
                setActive.run(lastAt, userId);
            }
        })();
    }

    activitySummary(now = Date.now()): Map<number, UserActivity> {
        const since = now - 30 * DAY;
        const sinceDay = new Date(since).toISOString().slice(0, 10);
        const rows = this.db.prepare(`
            SELECT u.id AS user_id,
                (SELECT COUNT(*) FROM activity_days a WHERE a.user_id = u.id AND a.day > ?) AS active_days_30,
                (SELECT COALESCE(SUM(requests), 0) FROM activity_days a WHERE a.user_id = u.id AND a.day > ?) AS requests_30,
                (SELECT COUNT(*) FROM audit WHERE target_id = u.id AND action = 'sign-in' AND at > ?) AS sign_ins_30,
                (SELECT COUNT(*) FROM audit WHERE target_id = u.id AND action IN ('sign-in-failed', 'sign-in-blocked') AND at > ?) AS failed_sign_ins_30
            FROM users u`).all(sinceDay, sinceDay, since, since) as UserActivity[];
        return new Map(rows.map((row) => [row.user_id, row]));
    }

    /** Distinct users active on each of the last `days` UTC days, oldest first. */
    dailyActiveUsers(days: number, now = Date.now()): { day: string; users: number }[] {
        const counts = new Map((this.db.prepare("SELECT day, COUNT(*) AS users FROM activity_days WHERE day > ? GROUP BY day")
            .all(new Date(now - days * DAY).toISOString().slice(0, 10)) as { day: string; users: number }[]).map((r) => [r.day, r.users]));
        return Array.from({ length: days }, (_, i) => {
            const day = new Date(now - (days - 1 - i) * DAY).toISOString().slice(0, 10);
            return { day, users: counts.get(day) ?? 0 };
        });
    }

    // Scripts that wait for an administrator

    getReview(id: number): ScriptReview | undefined {
        return this.db.prepare("SELECT * FROM script_reviews WHERE id = ?").get(id) as ScriptReview | undefined;
    }

    findReview(userId: number, hash: string): ScriptReview | undefined {
        return this.db.prepare("SELECT * FROM script_reviews WHERE user_id = ? AND hash = ?").get(userId, hash) as ScriptReview | undefined;
    }

    /** The scripts of one person, or of everybody: the ones that wait first, then the newest. */
    listReviews(userId?: number, limit = 200): ScriptReview[] {
        return this.db.prepare("SELECT * FROM script_reviews WHERE ? IS NULL OR user_id = ? ORDER BY status = 'pending' DESC, COALESCE(decided_at, requested_at) DESC, id DESC LIMIT ?")
            .all(userId ?? null, userId ?? null, limit) as ScriptReview[];
    }

    countPendingReviews(): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM script_reviews WHERE status = 'pending'").get() as { n: number }).n;
    }

    /** Adds a script that waits, and drops the oldest waiting ones of the person above `maxPending`. */
    addReview(review: Pick<ScriptReview, "user_id" | "hash" | "env" | "title" | "sources" | "findings">, maxPending: number, now: number): ScriptReview {
        return this.db.transaction(() => {
            const info = this.db.prepare(`INSERT INTO script_reviews (user_id, hash, env, title, sources, findings, requested_at)
                VALUES (@user_id, @hash, @env, @title, @sources, @findings, @now)`).run({ ...review, now });
            this.db.prepare(`DELETE FROM script_reviews WHERE user_id = @user_id AND status = 'pending' AND id NOT IN
                (SELECT id FROM script_reviews WHERE user_id = @user_id AND status = 'pending' ORDER BY id DESC LIMIT @maxPending)`)
                .run({ user_id: review.user_id, maxPending });
            return this.getReview(Number(info.lastInsertRowid)) as ScriptReview;
        })();
    }

    decideReview(id: number, status: ReviewStatus, decidedBy: number) {
        this.db.prepare("UPDATE script_reviews SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?").run(status, Date.now(), decidedBy, id);
    }

    listUnmailedReviews(): ScriptReview[] {
        return this.db.prepare("SELECT * FROM script_reviews WHERE status = 'pending' AND emailed_at IS NULL ORDER BY id").all() as ScriptReview[];
    }

    markReviewsMailed(ids: number[], now: number) {
        const mark = this.db.prepare("UPDATE script_reviews SET emailed_at = ? WHERE id = ?");
        this.db.transaction(() => { for (const id of ids) mark.run(now, id); })();
    }

    // Desktop apps that sync

    createSyncConnection(userId: number, name: string, setupPassword: string, setupTtlMs: number): { connection: SyncConnection; token: string } {
        const token = newToken();
        const now = Date.now();
        this.db.prepare("INSERT INTO sync_connections (user_id, name, token_hash, setup_hash, created_at, setup_expires_at) VALUES (?, ?, ?, ?, ?, ?)")
            .run(userId, name, hashToken(token), hashToken(setupPassword), now, now + setupTtlMs);
        return { connection: this.getSyncConnection(token) as SyncConnection, token };
    }

    getSyncConnection(token: string): SyncConnection | undefined {
        return this.db.prepare(`SELECT ${SYNC_CONNECTION_COLUMNS} FROM sync_connections WHERE token_hash = ?`).get(hashToken(token)) as SyncConnection | undefined;
    }

    listSyncConnections(userId: number): SyncConnection[] {
        return this.db.prepare(`SELECT ${SYNC_CONNECTION_COLUMNS} FROM sync_connections WHERE user_id = ? ORDER BY id`).all(userId) as SyncConnection[];
    }

    isSetupPassword(id: number, password: string): boolean {
        return !!this.db.prepare("SELECT 1 FROM sync_connections WHERE id = ? AND setup_hash = ? AND setup_expires_at > ?").get(id, hashToken(password), Date.now());
    }

    /** Records that the app signed in to sync, after which the setup password no longer works. */
    markSynced(id: number, ip: string) {
        const now = Date.now();
        this.db.prepare("UPDATE sync_connections SET setup_hash = NULL, setup_expires_at = NULL, connected_at = COALESCE(connected_at, ?), last_sync_at = ?, last_ip = ? WHERE id = ?")
            .run(now, now, ip, id);
    }

    deleteSyncConnection(id: number, userId: number) {
        this.db.prepare("DELETE FROM sync_connections WHERE id = ? AND user_id = ?").run(id, userId);
    }

    /** Returns how many there were. */
    deleteSyncConnectionsForUser(userId: number): number {
        return this.db.prepare("DELETE FROM sync_connections WHERE user_id = ?").run(userId).changes;
    }

    // Audit log

    audit(action: string, actor: Pick<User, "id" | "email"> | null, target: Pick<User, "id" | "email"> | null, ip: string | null, detail?: string) {
        this.db.prepare(`INSERT INTO audit (at, actor_id, actor_email, action, target_id, target_email, ip, detail)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(Date.now(), actor?.id ?? null, actor?.email ?? null, action, target?.id ?? null, target?.email ?? null, ip, detail ?? null);
    }

    listAudit(limit = 200): AuditEntry[] {
        return this.db.prepare("SELECT * FROM audit ORDER BY at DESC, id DESC LIMIT ?").all(limit) as AuditEntry[];
    }

    /** Drops expired sessions and tokens and audit entries past retention. */
    prune() {
        const now = Date.now();
        this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
        this.db.prepare("DELETE FROM tokens WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at <= ?)").run(now, now - 30 * DAY);
        this.db.prepare("DELETE FROM audit WHERE at <= ?").run(now - AUDIT_RETENTION_DAYS * DAY);
        this.db.prepare("DELETE FROM email_codes WHERE expires_at <= ?").run(now);
        this.db.prepare("DELETE FROM pending_totp WHERE created_at <= ?").run(now - 30 * 60_000);
        this.db.prepare("DELETE FROM devices WHERE last_seen_at <= ?").run(now - 400 * DAY);
        this.db.prepare("DELETE FROM activity_days WHERE day <= ?").run(new Date(now - 400 * DAY).toISOString().slice(0, 10));
    }
}
