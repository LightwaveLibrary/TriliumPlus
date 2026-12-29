import type { GatewayDb, ReviewStatus, ScriptReview, User } from "./db.ts";

/** How long the first script waits, so that the ones a page starts together share an email. */
const SETTLE_MS = 20 * 1000;
/** The administrators get at most one email in this time about the scripts of one person. */
const EMAIL_INTERVAL_MS = 10 * 60 * 1000;
const CHECK_MS = 10 * 1000;
const MAX_PENDING = 50;
const MAX_CODE_LENGTH = 2_000_000;
const MAX_FINDINGS = 100;
const MAX_LISTED = 15;

export interface ScriptSource {
    title: string;
    code: string;
}

export interface ScriptFinding {
    severity: "high" | "medium";
    /** What the script does, and why that matters. */
    message: string;
    /** The title of the note it is in. */
    note: string;
    line: number | null;
    excerpt: string;
}

/** A script that a user's Trilium did not run, with the report of its check. */
export interface ScriptSubmission {
    hash: string;
    env: "backend" | "frontend";
    title: string;
    sources: ScriptSource[];
    findings: ScriptFinding[];
}

export class ReviewError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

export interface ScriptReviewsOptions {
    db: GatewayDb;
    canSendEmail(): boolean;
    sendEmail(person: User, subject: string, text: string): Promise<void>;
    siteUrl(userId: number): string;
    /** Makes the Trilium of the person ask for the decisions again. */
    wakeUser(userId: number): void;
}

/**
 * Keeps the scripts that wait for an administrator, tells the administrators of them by email, and hands
 * the decisions to the Trilium of the person.
 */
export class ScriptReviews {
    private readonly options: ScriptReviewsOptions;
    private readonly now: () => number;
    private readonly lastEmailAt = new Map<number, number>();
    private timer: ReturnType<typeof setInterval> | undefined;
    private running: Promise<void> | undefined;

    constructor(options: ScriptReviewsOptions, now: () => number = Date.now) {
        this.options = options;
        this.now = now;
    }

    start() {
        this.timer = setInterval(() => void this.check().catch((error: unknown) => console.error("[scripts] could not check for scripts to tell of:", error)), CHECK_MS);
        this.timer.unref();
    }

    async stop() {
        clearInterval(this.timer);
        await this.running?.catch(() => undefined);
    }

    /** Takes a script of the user in, unless it is known. Resolves to what was decided about it. */
    submit(user: User, body: unknown): ReviewStatus {
        const { db } = this.options;
        const { hash, env, title, sources, findings } = readSubmission(body);
        const known = db.findReview(user.id, hash);
        if (known) return known.status;
        db.addReview({ user_id: user.id, hash, env, title, sources: JSON.stringify(sources), findings: JSON.stringify(findings) }, MAX_PENDING, this.now());
        db.audit("script-held", user, user, null, title);
        return "pending";
    }

    /** What was decided about the scripts of the user, by the hash of each. */
    decisions(userId: number): Record<string, ReviewStatus> {
        return Object.fromEntries(this.options.db.listReviews(userId, 10_000).map(({ hash, status }) => [hash, status]));
    }

    async decide(id: number, status: "approved" | "declined", admin: User, ip: string | null) {
        const { db, wakeUser, canSendEmail, sendEmail, siteUrl } = this.options;
        const review = db.getReview(id);
        const user = review && db.getUser(review.user_id);
        if (!review || !user || review.status === status) return;
        db.decideReview(id, status, admin.id);
        db.audit(`script-${status}`, admin, user, ip, review.title);
        wakeUser(user.id);
        if (user.id === admin.id || !canSendEmail()) return;
        const site = siteUrl(user.id);
        await sendEmail(user, `your script "${oneLine(review.title)}" was ${status}`,
            `Hi ${user.name},\n\n${admin.name} ${status} your script "${oneLine(review.title)}". `
            + (status === "approved" ? "It runs the next time it is started. If you change it, it is checked again." : "It won't run. If you change it, it is checked again.")
            + (site ? `\n\nYour scripts:\n${site}/plus/account\n` : "\n")).catch((error: unknown) => console.error("[scripts] could not email a decision:", error));
    }

    /** Sends the emails that are due. A check that is going on isn't started twice. */
    check(): Promise<void> {
        this.running ??= this.sendReports().finally(() => { this.running = undefined; });
        return this.running;
    }

    private async sendReports() {
        const { db, canSendEmail, sendEmail, siteUrl } = this.options;
        if (!canSendEmail()) return;
        for (const [userId, reviews] of Map.groupBy(db.listUnmailedReviews(), (review) => review.user_id)) {
            const isSettled = reviews.some((review) => this.now() - review.requested_at >= SETTLE_MS);
            const user = db.getUser(userId);
            if (!user || !isSettled || this.now() - (this.lastEmailAt.get(userId) ?? 0) < EMAIL_INTERVAL_MS) continue;
            this.lastEmailAt.set(userId, this.now());
            const admins = db.listUsers().filter((admin) => admin.role !== "member" && admin.status === "active");
            const sent = await Promise.allSettled(admins.map((admin) => {
                const { subject, text } = describeReviews(admin, user, reviews, siteUrl(admin.id));
                return sendEmail(admin, subject, text);
            }));
            for (const result of sent) if (result.status === "rejected") console.error("[scripts] could not email a report:", result.reason);
            // When nobody got it, it is tried again after the interval.
            if (sent.some((result) => result.status === "fulfilled")) db.markReviewsMailed(reviews.map(({ id }) => id), this.now());
        }
    }
}

export function reviewFindings(review: ScriptReview): ScriptFinding[] {
    return JSON.parse(review.findings) as ScriptFinding[];
}

export function reviewSources(review: ScriptReview): ScriptSource[] {
    return JSON.parse(review.sources) as ScriptSource[];
}

/** The email with the analysis of the scripts of one person that wait. */
export function describeReviews(admin: Pick<User, "name">, user: Pick<User, "name" | "email">, reviews: ScriptReview[], siteUrl: string): { subject: string; text: string } {
    const reports = reviews.slice(0, MAX_LISTED).map((review) => {
        const findings = reviewFindings(review);
        const lines = findings.slice(0, MAX_LISTED).map(({ severity, message, note, line, excerpt }) =>
            `  [${severity}] ${oneLine(message, 300)}\n      in "${oneLine(note)}"${line === null ? "" : `, line ${line}`}${excerpt ? `: ${oneLine(excerpt, 160)}` : ""}`);
        if (findings.length > MAX_LISTED) lines.push(`  And ${findings.length - MAX_LISTED} more findings.`);
        return `"${oneLine(review.title)}", ${ENV_LABELS[review.env]}\n${lines.join("\n")}\n`
            + (siteUrl ? `  Read the code and decide: ${siteUrl}/plus/admin/scripts/${review.id}\n` : "");
    });
    if (reviews.length > MAX_LISTED) reports.push(`And ${reviews.length - MAX_LISTED} more scripts.`);
    const one = reviews.length === 1;
    return {
        subject: one ? `a script of ${oneLine(user.name)} needs your approval` : `${reviews.length} scripts of ${oneLine(user.name)} need your approval`,
        text: `Hi ${admin.name},\n\nThe check of scripts stopped ${one ? "a script" : `${reviews.length} scripts`} of ${oneLine(user.name)} (${user.email}). `
            + `${one ? "It doesn't" : "They don't"} run unless an administrator approves ${one ? "it" : "them"}.\n\n${reports.join("\n")}\n`
            + (siteUrl ? "" : "Open Admin, Scripts in TriliumPlus to read the code and decide.\n\n")
            + "Approving allows this exact version for this person only. The check looks for known risks and can't prove that a script is safe, so approve only code that you understand or whose author you trust.\n"
    };
}

export const ENV_LABELS: Record<ScriptReview["env"], string> = {
    backend: "runs on the server",
    frontend: "runs in the browser"
};

function oneLine(text: string, length = 100): string {
    return text.replace(/\s+/g, " ").trim().slice(0, length);
}

/** Reads what a user's Trilium sent. Everything in it is outside input. */
function readSubmission(body: unknown): ScriptSubmission {
    const { hash, env, title, sources, findings } = (body ?? {}) as Record<string, unknown>;
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) || (env !== "backend" && env !== "frontend")
        || !Array.isArray(sources) || !Array.isArray(findings)) {
        throw new ReviewError(400, "Bad script.");
    }
    const text = (value: unknown, length: number) => typeof value === "string" ? value.slice(0, length) : "";
    const readSources = sources.map((source: Record<string, unknown> | null) => ({ title: text(source?.title, 300), code: String(source?.code ?? "") }));
    if (readSources.reduce((sum, { code }) => sum + code.length, 0) > MAX_CODE_LENGTH) throw new ReviewError(413, "The script is too long to be reviewed.");
    return {
        hash,
        env,
        title: text(title, 300) || "Untitled",
        sources: readSources,
        findings: findings.slice(0, MAX_FINDINGS).map((finding: Record<string, unknown> | null) => ({
            severity: finding?.severity === "medium" ? "medium" : "high",
            message: text(finding?.message, 500),
            note: text(finding?.note, 300),
            line: Number.isInteger(finding?.line) ? finding?.line as number : null,
            excerpt: text(finding?.excerpt, 300)
        }))
    };
}
