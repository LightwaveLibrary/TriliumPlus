import type {
    CollaborationAccessRequest, CollaborationInviteResponse, CollaborationObstacle, CollaborationPerson, NoteCollaboration
} from "@triliumnext/commons";
import { becca, type BNote, cls, events, getLog, getSql, utils, ws } from "@triliumnext/core";
import { t } from "i18next";

import { notifyOfChanges } from "./change_notice.js";
import { HubClient, HubError, type HubShare, type HubState } from "./hub_client.js";
import { forgetShare, markerId, markRoot, syncShare } from "./share_sync.js";
import { isShareableNoteId, isShareableNoteType } from "./snapshot.js";
import { createTables, getShareStates, loadBase } from "./state.js";

/** How long to wait after a change here, so that a burst of them goes out as one. */
const DEBOUNCE_MS = 700;
const RETRY_MS = 5_000;

const SHARED_ENTITIES = new Set([ "notes", "branches", "attributes", "attachments", "blobs", "note_reordering" ]);

let service: CollaborationService | undefined;

/** Whether this Trilium runs behind a TriliumPlus gateway, through which people share notes. */
export function isCollaborationAvailable() {
    return !!process.env.TRILIUM_COLLABORATION_URL && !!process.env.TRILIUM_COLLABORATION_TOKEN;
}

/**
 * Keeps the notes that people of the organization work on together up to date.
 *
 * @param onChange runs when the gateway tells of a change, which can be one of something else.
 */
export function startCollaboration(onChange?: () => Promise<void>) {
    const { TRILIUM_COLLABORATION_URL: url, TRILIUM_COLLABORATION_TOKEN: token } = process.env;
    if (url && token && !service) {
        service = new CollaborationService(new HubClient(url, token), onChange);
        service.start();
    }
}

/** @throws HubError when this Trilium has no gateway, or hasn't started the service yet. */
export function getCollaboration() {
    if (!service) {
        throw new HubError(503, t("collaboration.unavailable"));
    }
    return service;
}

export class CollaborationService {
    private state: HubState | undefined;
    private readonly stopped = new AbortController();
    private timer: ReturnType<typeof setTimeout> | undefined;
    /** The run that is going on, after which the next one starts. */
    private running: Promise<void> = Promise.resolve();

    constructor(
        private readonly hub: HubClient,
        private readonly onChange: () => Promise<void> = async () => {}
    ) {}

    start() {
        cls.init(() => getSql().transactional(() => createTables()));
        const onChange = ({ entityName }: { entityName: string }) => {
            if (SHARED_ENTITIES.has(entityName) && this.state?.shares.length) {
                this.schedule(DEBOUNCE_MS);
            }
        };
        events.subscribe([
            events.ENTITY_CREATED, events.ENTITY_CHANGED, events.ENTITY_DELETED,
            events.ENTITY_CHANGE_SYNCED, events.ENTITY_DELETE_SYNCED
        ], onChange);
        void this.watch();
    }

    async stop() {
        this.stopped.abort();
        clearTimeout(this.timer);
        await this.running;
    }

    /** Brings every share up to date, after a run that is going on. */
    sync(): Promise<void> {
        clearTimeout(this.timer);
        this.running = this.running.then(() => this.syncAll()).catch((e) => {
            logFailure("could not bring the shared notes up to date", e);
            this.schedule(RETRY_MS);
        });
        return this.running;
    }

    async getNote(noteId: string): Promise<NoteCollaboration> {
        const note = becca.getNoteOrThrow(noteId);
        const { userId, people, shares } = this.state = await this.hub.getState();
        const share = findShare(note, shares);
        return {
            share: share ?? null,
            userId,
            people: withMembers(people, share),
            obstacle: share ? null : findObstacle(note, shares)
        };
    }

    /** Shares the note, or changes who takes part when it is the root of a share already. */
    async setAccess(noteId: string, access: CollaborationAccessRequest): Promise<CollaborationInviteResponse> {
        const note = becca.getNoteOrThrow(noteId);
        const { shares } = await this.hub.getState();
        const share = findShare(note, shares);
        if (share) {
            return await this.hub.updateAccess(share.id, access);
        }
        if (findObstacle(note, shares)) {
            throw new HubError(400, t("collaboration.not-shareable"));
        }

        const response = await this.hub.createShare(noteId, note.title, access);
        cls.init(() => getSql().transactional(
            () => markRoot(response.share.id, noteId, response.share.role)));
        // A large folder takes a while, which the owner doesn't have to wait for.
        void this.sync();
        return response;
    }

    /** Ends the share of the note for everyone, or takes the user out of the share of somebody else. */
    async stopSharing(noteId: string) {
        const share = await this.requireShare(noteId);
        await (share.role === "owner" ? this.hub.deleteShare(share.id) : this.hub.leaveShare(share.id));
        await this.sync();
    }

    async getComments(noteId: string) {
        return await this.hub.getComments((await this.requireShare(noteId)).id, noteId);
    }

    async addComment(noteId: string, text: string) {
        return await this.hub.addComment((await this.requireShare(noteId)).id, noteId, text);
    }

    async deleteComment(noteId: string, commentId: string) {
        await this.hub.deleteComment((await this.requireShare(noteId)).id, commentId);
    }

    private async requireShare(noteId: string) {
        const note = becca.getNoteOrThrow(noteId);
        const { shares } = await (this.state ?? this.hub.getState());
        const share = findShare(note, shares);
        if (share) {
            return share;
        }
        throw new HubError(404, t("collaboration.not-shared"));
    }

    /** Runs a sync at the start and with every change that the gateway tells of. */
    private async watch() {
        const { signal } = this.stopped;
        let version: number | undefined;
        while (!signal.aborted) {
            try {
                const next = version === undefined
                    ? (await this.hub.getState()).version
                    : (await this.hub.waitForChange(version, signal)).version;
                if (next !== version) {
                    version = next;
                    await this.onChange();
                    await this.sync();
                    ws.sendMessageToAllClients({ type: "collaboration-changed" });
                    // After the sync, so that the notes to open are here.
                    await this.tellOfChanges();
                }
            } catch (e) {
                if (!signal.aborted) {
                    logFailure("the gateway did not answer", e);
                    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
                }
            }
        }
    }

    /** A failure must not hold up the notes themselves, so it is only logged. */
    private async tellOfChanges() {
        try {
            notifyOfChanges(await this.hub.takeChangesToTell());
        } catch (e) {
            logFailure("could not tell of the changes of others", e);
        }
    }

    private schedule(delay: number) {
        clearTimeout(this.timer);
        if (!this.stopped.signal.aborted) {
            this.timer = setTimeout(() => void this.sync(), delay);
            this.timer.unref();
        }
    }

    private async syncAll() {
        if (this.stopped.signal.aborted || !becca.loaded) {
            return;
        }
        this.state = await this.hub.getState();
        const shares = this.state.shares;
        const shareIds = new Set(shares.map(({ id }) => id));
        for (const state of getShareStates()) {
            if (!shareIds.has(state.shareId)) {
                forgetShare(state);
            }
        }

        let failure: unknown;
        for (const share of shares) {
            try {
                if (await syncShare(this.hub, share) === "root-deleted") {
                    await (share.role === "owner"
                        ? this.hub.deleteShare(share.id) : this.hub.leaveShare(share.id));
                }
            } catch (e) {
                // The other shares go on. A share that ended meanwhile is gone in the next run.
                failure = e;
            }
        }
        if (failure) {
            throw failure;
        }
    }
}

/** Adds the people of the share who are no longer listed, so that its owner can still change their access. */
function withMembers(people: CollaborationPerson[], share: HubShare | undefined): CollaborationPerson[] {
    const listed = new Set(people.map(({ id }) => id));
    const unlisted = share?.members.filter(({ id }) => !listed.has(id)) ?? [];
    return [ ...people, ...unlisted.map(({ id, name, email }) => ({ id, name, email })) ];
}

/** The share that a note belongs to, which the marker on the root of the share tells. */
function findShare(note: BNote, shares: HubShare[]) {
    return shares.find(({ id, rootNoteId }) => rootNoteId === note.noteId
        || note.getAttributes().some(({ attributeId }) => attributeId === markerId(id)));
}

function findObstacle(note: BNote, shares: HubShare[]): CollaborationObstacle | null {
    if (note.isProtected) {
        return "protected";
    }
    if (!isShareableNoteId(note.noteId) || !isShareableNoteType(note.type) || note.isVirtual
        || note.isHiddenCompletely()) {
        return "system";
    }
    const subtreeNoteIds = new Set(note.getSubtreeNoteIds());
    const isTaken = shares.some(({ id, rootNoteId }) => subtreeNoteIds.has(rootNoteId)
        || loadBase(id).has(`note:${note.noteId}`));
    return isTaken ? "contains-share" : null;
}

function logFailure(what: string, e: unknown) {
    const [ message ] = utils.safeExtractMessageAndStackFromError(e);
    getLog().error(`Collaboration: ${what}: ${message}`);
}
