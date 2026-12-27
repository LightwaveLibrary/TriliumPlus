/** What an invited person may do with a shared note: only read it, or write to it too. */
export type CollaborationAccess = "read" | "write";

/** What the user may do with a share. Its owner also decides who takes part. */
export type CollaborationRole = "owner" | CollaborationAccess;

/** Somebody of the same organization. */
export interface CollaborationPerson {
    id: number;
    name: string;
    email: string;
}

export interface CollaborationMember extends CollaborationPerson {
    role: CollaborationAccess;
    /** Whether the person accepted the invitation. Before that, they see nothing of the note. */
    accepted: boolean;
}

/** A note or folder that people of the organization work on together. */
export interface CollaborationShare {
    id: string;
    rootNoteId: string;
    title: string;
    role: CollaborationRole;
    owner: CollaborationPerson;
    members: CollaborationMember[];
}

/** Why a note can't be opened for collaboration. */
export type CollaborationObstacle = "protected" | "system" | "contains-share";

/** The answer of `GET /api/collaboration/notes/:noteId`. */
export interface NoteCollaboration {
    /** The share that the note is in, or `null`. */
    share: CollaborationShare | null;
    /** The ID of the user among `people`. */
    userId: number;
    people: CollaborationPerson[];
    obstacle: CollaborationObstacle | null;
}

/** Whom the owner wants in the share, and what each of them may do. */
export interface CollaborationAccessRequest {
    members: { id: number; role: CollaborationAccess }[];
}

/** The answer to a change of who takes part. */
export interface CollaborationInviteResponse {
    share: CollaborationShare;
    /** Whether the invitations went out by email. Without it, the owner passes on `invitationUrl`. */
    isEmailed: boolean;
    invitationUrl: string;
}

export interface CollaborationComment {
    id: string;
    noteId: string;
    authorId: number;
    authorName: string;
    text: string;
    /** Milliseconds since the epoch. */
    createdAt: number;
    canDelete: boolean;
}

/** The label on the root of a share that tells the user's role. The notes below inherit it. */
export const COLLABORATION_LABEL = "collaboration";
