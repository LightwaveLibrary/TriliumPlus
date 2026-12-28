import type { CollaborationStore, NoteChange, NoticeChannel, PeopleDirectory, Person } from "./collaboration.ts";

/** A person gets at most one notice in this time through each channel. */
export const NOTICE_INTERVAL_MS = 60 * 60 * 1000;
/** How long the first change waits, so that its notice covers a whole edit and not its first words. */
export const SETTLE_MS = 5 * 60 * 1000;
const CHECK_MS = 60 * 1000;
const MAX_LISTED = 30;

export interface ChangeNoticesOptions {
    store: CollaborationStore;
    people: PeopleDirectory;
    /** Whether the person gets these emails: they didn't turn them off, and the server can send. */
    isEmailed(userId: number): boolean;
    sendEmail(person: Person, changes: NoteChange[]): Promise<void>;
}

/**
 * Tells people what others changed in the notes they share, by email and on the bell of their Trilium. A
 * notice lists every note that changed since the one before. The email goes out from here. For the bell, the
 * person's Trilium is woken and takes the changes with `takeForBell()`.
 */
export class ChangeNotices {
    private readonly options: ChangeNoticesOptions;
    private readonly now: () => number;
    /** Since when changes wait, by channel and person. After a restart, they wait anew. */
    private readonly waitingSince = new Map<string, number>();
    /** The people whose Trilium was woken and hasn't asked yet. */
    private readonly woken = new Set<number>();
    private timer: ReturnType<typeof setInterval> | undefined;
    private running: Promise<void> | undefined;

    constructor(options: ChangeNoticesOptions, now: () => number = Date.now) {
        this.options = options;
        this.now = now;
    }

    start() {
        this.timer = setInterval(() => void this.check().catch((error: unknown) => console.error("[collaboration] could not check for changes to tell of:", error)), CHECK_MS);
        this.timer.unref();
    }

    async stop() {
        clearInterval(this.timer);
        await this.running?.catch(() => undefined);
    }

    /** Sends the notices that are due. A check that is going on isn't started twice. */
    check(): Promise<void> {
        this.running ??= this.checkAll().finally(() => { this.running = undefined; });
        return this.running;
    }

    /** What the bell of a person has to tell now, which counts as told from then on. */
    takeForBell(userId: number): NoteChange[] {
        const changes = this.due(userId, "bell");
        if (!changes) return [];
        this.woken.delete(userId);
        this.finish(userId, "bell", changes.reached, this.now());
        return changes.changes;
    }

    private async checkAll() {
        const { store, people, isEmailed, sendEmail } = this.options;
        for (const person of people.listActive()) {
            if (this.due(person.id, "bell") && !this.woken.has(person.id)) {
                this.woken.add(person.id);
                store.wakeUser(person.id);
            }

            if (!isEmailed(person.id)) {
                // Turning the emails on later doesn't bring what happened until then.
                const { reached } = store.pendingChanges(person.id, "email");
                if (reached.size) this.finish(person.id, "email", reached, null);
                continue;
            }
            const pending = this.due(person.id, "email");
            if (!pending) continue;
            try {
                await sendEmail(person, pending.changes);
                this.finish(person.id, "email", pending.reached, this.now());
            } catch (error) {
                console.error("[collaboration] could not email the changes of shared notes:", error);
                // The changes stay for a later try.
                this.waitingSince.set(`email:${person.id}`, this.now());
            }
        }
    }

    /** The changes to tell of now, or `undefined` while there are none or it is too early. */
    private due(userId: number, channel: NoticeChannel) {
        const { store } = this.options;
        const pending = store.pendingChanges(userId, channel);
        const key = `${channel}:${userId}`;
        if (!pending.changes.length) {
            this.waitingSince.delete(key);
            return undefined;
        }
        const since = this.waitingSince.get(key) ?? this.now();
        this.waitingSince.set(key, since);
        const isDue = this.now() - since >= SETTLE_MS && this.now() - store.lastNoticeAt(userId, channel) >= NOTICE_INTERVAL_MS;
        return isDue ? pending : undefined;
    }

    private finish(userId: number, channel: NoticeChannel, reached: Map<string, number>, sentAt: number | null) {
        this.options.store.markNoticed(userId, channel, reached, sentAt);
        this.waitingSince.delete(`${channel}:${userId}`);
    }
}

/** The subject and the text of the email that lists `changes`. */
export function describeChanges(name: string, changes: NoteChange[], siteUrl: string): { subject: string; text: string } {
    const folders = new Map<string, NoteChange[]>();
    for (const change of changes.slice(0, MAX_LISTED)) folders.set(change.rootNoteId, [ ...folders.get(change.rootNoteId) ?? [], change ]);
    const lists = [ ...folders.values() ].map((listed) => [
        `In "${oneLine(listed[0].rootTitle)}":`,
        ...listed.map(({ title, kind, authors }) => `- "${oneLine(title)}" was ${kind}${authors.length ? ` by ${authors.map(oneLine).join(", ")}` : ""}`)
    ].join("\n"));
    if (changes.length > MAX_LISTED) lists.push(`And ${changes.length - MAX_LISTED} more.`);
    return {
        subject: changes.length === 1 ? `"${oneLine(changes[0].title)}" was ${changes[0].kind}` : `${changes.length} shared notes changed`,
        text: `Hi ${name},\n\nOther people changed notes that you share in TriliumPlus.\n\n${lists.join("\n\n")}\n\n`
            + (siteUrl ? `Open your notes:\n${siteUrl}/\n\nTo stop these emails, untick them under Collaboration on your account page:\n${siteUrl}/plus/account\n`
                : "To stop these emails, untick them under Collaboration on your account page.\n")
    };
}

function oneLine(text: string): string {
    return text.replace(/\s+/g, " ").slice(0, 100);
}
