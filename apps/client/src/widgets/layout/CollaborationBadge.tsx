import appContext from "../../components/app_context";
import { t } from "../../services/i18n";
import { BadgeWithDropdown } from "../react/Badge";
import { FormListItem } from "../react/FormList";
import { useNoteComments } from "../react/hooks/collaboration";
import { useNoteLabel } from "../react/hooks/note";
import { useNoteContext } from "../react/hooks/note_context";

/** Marks a note that people of the organization work on together, with its number of comments. */
export function CollaborationBadge() {
    const { note } = useNoteContext();
    const [ role ] = useNoteLabel(note, "collaboration");
    const { comments } = useNoteComments(note);
    if (!note || !role) {
        return null;
    }

    const count = comments?.length ?? 0;
    return (
        <BadgeWithDropdown
            icon="bx bx-group"
            text={count
                ? t("collaboration.badge-with-comments", { count })
                : t("collaboration.badge")}
            className="collaboration-badge"
        >
            <FormListItem
                icon="bx bx-comment-detail"
                onClick={() => appContext.triggerEvent(
                    "selectRightPaneTab", { tabId: "comments", peek: true })}
            >
                {count ? t("collaboration.comments-with-count", { count }) : t("collaboration.comments")}
            </FormListItem>
            <FormListItem
                icon="bx bx-group"
                onClick={() => appContext.triggerCommand(
                    "showCollaborationDialog", { noteId: note.noteId })}
            >{t("collaboration.people-menu-item")}</FormListItem>
        </BadgeWithDropdown>
    );
}
