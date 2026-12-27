import "./CollaborationComments.css";

import type { CollaborationComment } from "@triliumnext/commons";
import { useState } from "preact/hooks";

import dialog from "../../services/dialog";
import { t } from "../../services/i18n";
import server from "../../services/server";
import { formatDateTime } from "../../utils/formatters";
import ActionButton from "../react/ActionButton";
import Button from "../react/Button";
import FormTextArea from "../react/FormTextArea";
import { useNoteComments } from "../react/hooks/collaboration";
import { useActiveNoteContext } from "../react/hooks/tree";
import RightPanelWidget from "./RightPanelWidget";

/** The comments on a shared note. Everyone in the share writes them, also with read access. */
export default function CollaborationComments() {
    const { note } = useActiveNoteContext();
    const { comments, reload } = useNoteComments(note);

    return (
        <RightPanelWidget id="collaborationComments" title={t("collaboration.comments")} grow>
            <div className="collaboration-comments">
                {comments && (comments.length > 0 ? (
                    <ul className="collaboration-comment-list">
                        {comments.map((comment) => (
                            <Comment key={comment.id} comment={comment} onDeleted={reload} />
                        ))}
                    </ul>
                ) : (
                    <p className="collaboration-comments-empty">{t("collaboration.no-comments")}</p>
                ))}
                {/* A draft belongs to its note. */}
                {note && <NewComment key={note.noteId} noteId={note.noteId} onAdded={reload} />}
            </div>
        </RightPanelWidget>
    );
}

function Comment({ comment, onDeleted }: {
    comment: CollaborationComment;
    onDeleted: () => Promise<void>;
}) {
    const { id, noteId, authorName, createdAt, text, canDelete } = comment;

    async function remove() {
        if (await dialog.confirm(t("collaboration.delete-comment-confirm"))) {
            await server.remove(`collaboration/notes/${noteId}/comments/${id}`);
            await onDeleted();
        }
    }

    return (
        <li>
            <div className="collaboration-comment-header">
                <span className="collaboration-comment-author">{authorName}</span>
                <span className="collaboration-comment-date">
                    {formatDateTime(createdAt, "medium", "short")}
                </span>
                {canDelete && (
                    <ActionButton icon="bx bx-trash" text={t("collaboration.delete-comment")}
                        onClick={() => void remove()} />
                )}
            </div>
            <div className="collaboration-comment-text">{text}</div>
        </li>
    );
}

function NewComment({ noteId, onAdded }: { noteId: string; onAdded: () => Promise<void> }) {
    const [ text, setText ] = useState("");
    const [ isSending, setSending ] = useState(false);
    const canSend = !!text.trim() && !isSending;

    async function send() {
        if (!canSend) {
            return;
        }
        setSending(true);
        try {
            await server.post(`collaboration/notes/${noteId}/comments`, { text });
            setText("");
            await onAdded();
        } finally {
            setSending(false);
        }
    }

    return (
        <form onSubmit={(e) => {
            e.preventDefault();
            void send();
        }}>
            <FormTextArea
                rows={3} currentValue={text} onChange={setText}
                aria-label={t("collaboration.write-comment")}
                placeholder={t("collaboration.write-comment")}
                onKeyDown={(e: KeyboardEvent) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        void send();
                    }
                }}
            />
            <Button text={t("collaboration.send-comment")} kind="primary" size="small" disabled={!canSend} />
        </form>
    );
}
