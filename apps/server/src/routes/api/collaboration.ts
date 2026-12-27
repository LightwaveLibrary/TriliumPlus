import type { CollaborationAccessRequest } from "@triliumnext/commons";
import { getLog, NotFoundError } from "@triliumnext/core";
import type { Request } from "express";
import { t } from "i18next";

import { type CollaborationService, getCollaboration } from "../../services/collaboration/index.js";
import { HubError } from "../../services/collaboration/hub_client.js";

function getNote(req: Request<{ noteId: string }>) {
    return answer((collaboration) => collaboration.getNote(req.params.noteId));
}

function setAccess(req: Request<{ noteId: string }, unknown, CollaborationAccessRequest>) {
    return answer((collaboration) => collaboration.setAccess(req.params.noteId, req.body));
}

function stop(req: Request<{ noteId: string }>) {
    return answer((collaboration) => collaboration.stopSharing(req.params.noteId));
}

function getComments(req: Request<{ noteId: string }>) {
    return answer((collaboration) => collaboration.getComments(req.params.noteId));
}

function addComment(req: Request<{ noteId: string }, unknown, { text?: unknown }>) {
    return answer((collaboration) =>
        collaboration.addComment(req.params.noteId, String(req.body.text ?? "")));
}

function deleteComment(req: Request<{ noteId: string; commentId: string }>) {
    return answer((collaboration) =>
        collaboration.deleteComment(req.params.noteId, req.params.commentId));
}

/** Passes a refusal of the gateway on to the client with its reason. */
async function answer<T>(ask: (collaboration: CollaborationService) => Promise<T>) {
    try {
        return await ask(getCollaboration());
    } catch (e) {
        if (e instanceof HubError && e.status < 500 && e.status !== 401) {
            // The client shows the message of these two statuses alone to the user.
            return [ e.status === 404 ? 404 : 400, { message: e.message } ];
        }
        if (e instanceof NotFoundError) {
            throw e;
        }
        getLog().error(`Collaboration: ${e}`);
        return [ 503, { message: t("collaboration.unavailable") } ];
    }
}

export default { getNote, setAccess, stop, getComments, addComment, deleteComment };
