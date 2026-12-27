import "./collaboration.css";

import type {
    CollaborationAccess, CollaborationInviteResponse, CollaborationPerson, NoteCollaboration
} from "@triliumnext/commons";
import { useState } from "preact/hooks";

import froca from "../../services/froca";
import { copyTextWithToast } from "../../services/clipboard_ext";
import dialog from "../../services/dialog";
import { t } from "../../services/i18n";
import server from "../../services/server";
import toast from "../../services/toast";
import Button from "../react/Button";
import { Card, CardSection } from "../react/Card";
import FormSelect from "../react/FormSelect";
import FormTextBox from "../react/FormTextBox";
import { useTriliumEvent } from "../react/hooks/events";
import Modal from "../react/Modal";
import NoItems from "../react/NoItems";

/** Above this many people, a field to filter them shows. */
const FILTER_THRESHOLD = 8;

/** What the owner picked for each person, by their ID. A person without an entry has no access. */
type PickedAccess = ReadonlyMap<number, CollaborationAccess>;

interface ShownNote {
    noteId: string;
    title: string;
    collaboration: NoteCollaboration;
}

/**
 * Who a note or folder is shared with. Its owner invites people here and picks what each may do,
 * and everybody else sees the people and can leave.
 */
export default function CollaborationDialog() {
    const [ shown, setShown ] = useState(false);
    const [ note, setNote ] = useState<ShownNote>();
    const [ access, setAccess ] = useState<PickedAccess>(new Map());
    const [ filter, setFilter ] = useState("");
    const [ isSaving, setSaving ] = useState(false);
    /** The link to pass on, once an invitation couldn't go out by email. */
    const [ invitationUrl, setInvitationUrl ] = useState<string>();

    useTriliumEvent("showCollaborationDialog", async ({ noteId }) => {
        const collaboration = await server.get<NoteCollaboration>(`collaboration/notes/${noteId}`);
        const title = collaboration.share?.title || (await froca.getNote(noteId))?.title || "";
        setNote({ noteId, title, collaboration });
        setAccess(new Map(collaboration.share?.members.map(({ id, role }) => [ id, role ])));
        setFilter("");
        setInvitationUrl(undefined);
        setShown(true);
    });

    const share = note?.collaboration.share;
    const canManage = !!note && !note.collaboration.obstacle && (!share || share.role === "owner");

    async function save() {
        if (!note || !canManage || isSaving) {
            return;
        }
        setSaving(true);
        try {
            const known = new Set(share?.members.map(({ id }) => id));
            const members = [ ...access ].map(([ id, role ]) => ({ id, role }));
            const hasNewPeople = members.some(({ id }) => !known.has(id));
            const response = await server.put<CollaborationInviteResponse>(
                `collaboration/notes/${note.noteId}`, { members });
            if (hasNewPeople && !response.isEmailed) {
                setNote({ ...note, collaboration: { ...note.collaboration, share: response.share } });
                setInvitationUrl(response.invitationUrl);
                return;
            }
            toast.showMessage(hasNewPeople
                ? t("collaboration.invitations-sent") : t("collaboration.saved"));
            setShown(false);
        } finally {
            setSaving(false);
        }
    }

    async function end() {
        if (!note || !share) {
            return;
        }
        const message = share.role === "owner"
            ? t("collaboration.stop-confirm", { title: share.title })
            : t("collaboration.leave-confirm", { title: share.title });
        if (await dialog.confirm(message)) {
            await server.remove(`collaboration/notes/${note.noteId}`);
            setShown(false);
        }
    }

    return (
        <Modal
            className="collaboration-dialog"
            title={t("collaboration.dialog-title", { title: note?.title })}
            size="md"
            helpPageId="JDUbbRXFmZEG"
            onSubmit={() => void save()}
            onHidden={() => setShown(false)}
            show={shown}
            footer={<>
                {share && (
                    <Button
                        className="collaboration-end"
                        text={share.role === "owner" ? t("collaboration.stop") : t("collaboration.leave")}
                        onClick={() => void end()}
                    />
                )}
                <Button
                    text={canManage && !invitationUrl ? t("collaboration.cancel") : t("collaboration.close")}
                    onClick={() => setShown(false)}
                />
                {canManage && (
                    <Button
                        text={share ? t("collaboration.save") : t("collaboration.invite")}
                        kind="primary"
                        disabled={isSaving || (!share && access.size === 0)}
                    />
                )}
            </>}
        >
            {note && <Body
                note={note} canManage={canManage} access={access} setAccess={setAccess}
                filter={filter} setFilter={setFilter}
            />}
            {invitationUrl && <InvitationLink url={invitationUrl} />}
        </Modal>
    );
}

function Body({ note, canManage, access, setAccess, filter, setFilter }: {
    note: ShownNote;
    canManage: boolean;
    access: PickedAccess;
    setAccess: (access: PickedAccess) => void;
    filter: string;
    setFilter: (filter: string) => void;
}) {
    const { share, userId, people, obstacle } = note.collaboration;
    if (obstacle) {
        return <NoItems icon="bx bx-block" text={obstacleText(obstacle)} />;
    }
    if (share && !canManage) {
        return <>
            <p className="collaboration-intro">
                {t("collaboration.shared-by", { name: nameOf(share.owner) })}
            </p>
            <Card>
                <CardSection noPadding>
                    <ul className="collaboration-people">
                        {share.members.map((member) => (
                            <li key={member.id}>
                                <Person person={member} isPending={!member.accepted} />
                                <span>{accessLabel(member.role)}</span>
                            </li>
                        ))}
                    </ul>
                </CardSection>
            </Card>
        </>;
    }

    const others = people.filter(({ id }) => id !== userId);
    if (!others.length) {
        return <NoItems icon="bx bx-group" text={t("collaboration.no-people")} />;
    }
    const pendingIds = new Set(
        share?.members.filter(({ accepted }) => !accepted).map(({ id }) => id));
    const query = filter.trim().toLowerCase();
    const listed = others.filter(({ name, email }) =>
        `${name} ${email}`.toLowerCase().includes(query));

    function pick(id: number, value: string) {
        const next = new Map(access);
        if (value === "read" || value === "write") {
            next.set(id, value);
        } else {
            next.delete(id);
        }
        setAccess(next);
    }

    return <>
        <p className="collaboration-intro">{t("collaboration.intro")}</p>
        {others.length > FILTER_THRESHOLD && (
            <FormTextBox className="collaboration-filter" currentValue={filter} onChange={setFilter}
                placeholder={t("collaboration.filter-people")} aria-label={t("collaboration.filter-people")} />
        )}
        <Card>
            <CardSection noPadding>
                <ul className="collaboration-people">
                    {listed.map((person) => (
                        <li key={person.id}>
                            <Person person={person} isPending={pendingIds.has(person.id)} />
                            <FormSelect
                                aria-label={t("collaboration.access-of", { name: nameOf(person) })}
                                values={[
                                    { role: "none", title: t("collaboration.access-none") },
                                    { role: "read", title: accessLabel("read") },
                                    { role: "write", title: accessLabel("write") }
                                ]}
                                keyProperty="role" titleProperty="title"
                                currentValue={access.get(person.id) ?? "none"}
                                onChange={(value) => pick(person.id, value)}
                            />
                        </li>
                    ))}
                </ul>
            </CardSection>
        </Card>
    </>;
}

function Person({ person, isPending }: { person: CollaborationPerson; isPending: boolean }) {
    return (
        <div className="collaboration-person">
            <div>{nameOf(person)}</div>
            <div className="collaboration-person-detail">
                {isPending ? t("collaboration.pending", { email: person.email }) : person.email}
            </div>
        </div>
    );
}

function InvitationLink({ url }: { url: string }) {
    return <>
        <p className="collaboration-link-hint">{t("collaboration.link-hint")}</p>
        <div className="collaboration-link">
            <FormTextBox currentValue={url} readOnly aria-label={t("collaboration.invitation-link")} />
            <Button icon="bx bx-copy" text={t("collaboration.copy-link")}
                onClick={() => void copyTextWithToast(url)} />
        </div>
    </>;
}

function nameOf({ name, email }: CollaborationPerson) {
    return name || email;
}

function accessLabel(role: CollaborationAccess) {
    return role === "write" ? t("collaboration.access-write") : t("collaboration.access-read");
}

function obstacleText(obstacle: NonNullable<NoteCollaboration["obstacle"]>) {
    switch (obstacle) {
        case "protected": return t("collaboration.obstacle-protected");
        case "contains-share": return t("collaboration.obstacle-contains-share");
        case "system": return t("collaboration.obstacle-system");
    }
}
