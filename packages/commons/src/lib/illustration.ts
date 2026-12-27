/**
 * The media type of an illustration note, a `code` note of this media type as a handwriting note is
 * one of its own. Its content is the JSON that the client's `writeDrawing()` writes.
 */
export const ILLUSTRATION_MIME = "application/vnd.triliumplus.illustration+json";

/** The title of the attachment that holds the preview picture of an illustration note. */
export const ILLUSTRATION_PREVIEW_TITLE = "illustration-export.svg";

/** The extension, without the dot, of a file that holds an illustration. */
export const ILLUSTRATION_FILE_EXTENSION = "triliumart";

/**
 * The latest version of the saved content, which this build reads and writes. A note of a later
 * version is shown read-only, as this build cannot tell what a save would lose.
 */
export const ILLUSTRATION_FORMAT_VERSION = 1;

/** Whether a note of `type` and `mime` is an illustration note. */
export function isIllustrationNote(type: string | null | undefined, mime: string | null | undefined) {
    return type === "code" && mime === ILLUSTRATION_MIME;
}
