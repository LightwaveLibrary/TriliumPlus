import type { CollaborationComment } from "@triliumnext/commons";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";

import type FNote from "../../../entities/fnote";
import server from "../../../services/server";
import { useTriliumEvent } from "./events";
import { useNoteLabel } from "./note";

/**
 * The comments on a shared note, read again when somebody writes one. `comments` is `undefined`
 * until they arrive and for a note that isn't shared.
 */
export function useNoteComments(note: FNote | null | undefined) {
    const [ role ] = useNoteLabel(note, "collaboration");
    const [ loaded, setLoaded ] = useState<{ noteId: string; comments: CollaborationComment[] }>();
    const noteId = role ? note?.noteId : undefined;
    const requestId = useRef(0);

    const load = useCallback(async () => {
        const id = ++requestId.current;
        if (!noteId) {
            return;
        }
        try {
            const comments = await server.getWithSilentErrors<CollaborationComment[]>(
                `collaboration/notes/${noteId}/comments`);
            if (id === requestId.current) {
                setLoaded({ noteId, comments });
            }
        } catch {
            // The gateway is out of reach or the note isn't sent yet. A change reads them again.
        }
    }, [ noteId ]);

    useEffect(() => void load(), [ load ]);
    useTriliumEvent("collaborationChanged", () => void load());

    return {
        comments: loaded && loaded.noteId === noteId ? loaded.comments : undefined,
        reload: load
    };
}
