import { useEffect, useRef, useState } from "preact/hooks";

import { t } from "../../../services/i18n";
import Button from "../../react/Button";
import FormCheckbox from "../../react/FormCheckbox";
import FormGroup from "../../react/FormGroup";
import { FormListItem } from "../../react/FormList";
import Modal from "../../react/Modal";
import SegmentedChoice from "../../react/SegmentedChoice";
import Slider from "../../react/Slider";
import type { Drawing } from "./illustration_document";
import { createExport, type ExportKind } from "./illustration_files";
import { type ImportedFile, ImportError, readImport } from "./illustration_import";
import type { IllustrationSettings } from "./illustration_settings";
import type { StrokeReport } from "./illustration_surface";
import {
    MAX_STEADINESS, PALM_GUARD_TIMES, type PalmGuard, PRESSURE_CURVES, type PressureFeel
} from "./input_tuning";
import tutorialPoster from "./tutorial.jpg?url";
import tutorialVideo from "./tutorial.mp4?url";

interface ImportDialogProps {
    file: File;
    /** Puts the content into the drawing, or replaces the drawing with it. */
    onImport(imported: ImportedFile, isReplacing: boolean): Promise<void>;
    onClose(): void;
}

/** Says what a chosen file holds and asks where it goes. */
export function ImportDialog({ file, onImport, onClose }: ImportDialogProps) {
    const [ imported, setImported ] = useState<ImportedFile>();
    const [ error, setError ] = useState("");
    const [ isImporting, setImporting ] = useState(false);

    useEffect(() => {
        let isCurrent = true;
        void readImport(file).then((result) => {
            if (isCurrent) setImported(result);
        }, (e) => {
            if (!isCurrent) return;
            const problem = e instanceof ImportError ? e.problem : "unknown";
            setError(t(`illustration.import_error_${problem}`));
        });
        return () => {
            isCurrent = false;
        };
    }, [ file ]);

    async function finish(isReplacing: boolean) {
        if (!imported) return;
        setImporting(true);
        setError("");
        try {
            await onImport(imported, isReplacing);
            onClose();
        } catch (e) {
            console.error("Could not import a file into an illustration", e);
            setError(t("illustration.import_failed"));
            setImporting(false);
        }
    }

    const summary = imported
        ? t(`illustration.import_${imported.kind}`, { count: imported.layerCount })
        : t("illustration.import_reading", { name: file.name });
    return (
        <Modal
            className="illustration-dialog"
            title={t("illustration.import_title")}
            size="md"
            portal
            show
            onHidden={onClose}
            footer={(
                <>
                    <Button
                        text={t("illustration.import_replace")}
                        disabled={!imported || isImporting}
                        onClick={() => void finish(true)}
                    />
                    <Button
                        text={t("illustration.import_add")}
                        kind="primary"
                        disabled={!imported || isImporting}
                        onClick={() => void finish(false)}
                    />
                </>
            )}
        >
            {(imported || !error) && <p>{summary}</p>}
            {imported && <p>{t("illustration.import_replace_hint")}</p>}
            {error && <p role="alert">{error}</p>}
        </Modal>
    );
}

const EXPORT_KINDS: { kind: ExportKind, icon: string }[] = [
    { kind: "png", icon: "bx bx-image" },
    { kind: "trimmed", icon: "bx bx-crop" },
    { kind: "svg", icon: "bx bx-shape-polygon" },
    { kind: "drawing", icon: "bx bx-palette" }
];

interface ExportDialogProps {
    drawing: Drawing;
    /** The title of the note, which names the file. */
    title: string;
    onClose(): void;
}

/**
 * Makes a file of the drawing and offers it as a link. Safari on iPadOS saves a file only for a tap,
 * and the one that picked the format is too long ago once a page is drawn at print size.
 */
export function ExportDialog({ drawing, title, onClose }: ExportDialogProps) {
    const [ status, setStatus ] = useState("");
    const [ isWorking, setWorking ] = useState(false);
    const [ file, setFile ] = useState<{ name: string, url: string }>();
    const isClosedRef = useRef(false);
    useEffect(() => () => {
        isClosedRef.current = true;
    }, []);
    useEffect(() => () => {
        if (file) URL.revokeObjectURL(file.url);
    }, [ file ]);

    async function start(kind: ExportKind) {
        setWorking(true);
        setFile(undefined);
        const showProgress = (share: number) =>
            setStatus(t("illustration.export_progress", { percent: Math.round(share * 100) }));
        try {
            const result = await createExport(drawing, title, kind, showProgress);
            if (isClosedRef.current) return;
            setFile({ name: result.name, url: URL.createObjectURL(result) });
            setStatus(t("illustration.export_ready", { name: result.name }));
        } catch (e) {
            console.error("Could not export an illustration", e);
            setStatus(t("illustration.export_failed"));
        }
        setWorking(false);
    }

    return (
        <Modal
            className="illustration-dialog"
            title={t("illustration.export_title")}
            size="md"
            portal
            show
            onHidden={onClose}
            footer={(
                <>
                    <span role="status">{status}</span>
                    {file && (
                        <a
                            className="btn btn-primary"
                            href={file.url}
                            download={file.name}
                            // `goToLink()` listens on the document and cancels links it cannot open.
                            onClick={(e) => e.stopPropagation()}
                        >
                            {t("illustration.export_save")}
                        </a>
                    )}
                </>
            )}
            footerAlignment="between"
        >
            <ul className="illustration-export-kinds">
                {EXPORT_KINDS.map(({ kind, icon }) => (
                    <FormListItem
                        key={kind}
                        icon={icon}
                        disabled={isWorking}
                        description={t(`illustration.export_${kind}_hint`)}
                        onClick={() => void start(kind)}
                    >
                        {t(`illustration.export_${kind}`)}
                    </FormListItem>
                ))}
            </ul>
        </Modal>
    );
}

interface SettingsDialogProps {
    settings: IllustrationSettings;
    lastStroke: StrokeReport | undefined;
    onChange(changes: Partial<IllustrationSettings>): void;
    onClose(): void;
}

/** How the pencil, palms and fingers behave on this device. */
export function SettingsDialog({ settings, lastStroke, onChange, onClose }: SettingsDialogProps) {
    return (
        <Modal
            className="illustration-dialog"
            title={t("illustration.settings_title")}
            size="md"
            portal
            show
            onHidden={onClose}
        >
            <FormGroup name="pressure" label={t("illustration.pressure")}>
                <SegmentedChoice
                    options={(Object.keys(PRESSURE_CURVES) as PressureFeel[]).map((value) =>
                        ({ value, label: t(`illustration.pressure_${value}`) }))}
                    currentValue={settings.pressure}
                    onChange={(pressure) => onChange({ pressure })}
                />
            </FormGroup>
            <FormGroup name="palm-guard" label={t("illustration.palm_guard")} description={t("illustration.palm_guard_hint")}>
                <SegmentedChoice
                    options={(Object.keys(PALM_GUARD_TIMES) as PalmGuard[]).map((value) =>
                        ({ value, label: t(`illustration.palm_guard_${value}`) }))}
                    currentValue={settings.palmGuard}
                    onChange={(palmGuard) => onChange({ palmGuard })}
                />
            </FormGroup>
            <FormGroup name="steadiness" label={t("illustration.steadiness")} description={t("illustration.steadiness_hint")}>
                <Slider
                    value={settings.steadiness * 100}
                    max={MAX_STEADINESS * 100}
                    onChange={(percent) => onChange({ steadiness: percent / 100 })}
                />
            </FormGroup>
            <FormCheckbox
                label={t("illustration.finger_drawing")}
                currentValue={settings.fingerDrawing}
                onChange={(fingerDrawing) => onChange({ fingerDrawing })}
            />
            <FormCheckbox
                label={t("illustration.two_finger_undo")}
                currentValue={settings.twoFingerUndo}
                onChange={(twoFingerUndo) => onChange({ twoFingerUndo })}
            />
            <h5>{t("illustration.pencil_check")}</h5>
            <p>{describeStroke(lastStroke)}</p>
        </Modal>
    );
}

/** The video that shows how to make a page from the first line to the printed file. */
export function TutorialDialog({ onClose }: { onClose(): void }) {
    return (
        <Modal
            className="illustration-dialog illustration-tutorial-dialog"
            title={t("illustration.tutorial_title")}
            size="xl"
            portal
            show
            onHidden={onClose}
        >
            {/* Without `playsInline`, an iPhone leaves the note for its own player. */}
            <video src={tutorialVideo} poster={tutorialPoster} controls playsInline preload="metadata" />
        </Modal>
    );
}

function describeStroke(stroke: StrokeReport | undefined) {
    if (!stroke) return t("illustration.pencil_check_empty");
    if (stroke.pointerType !== "pen") return t("illustration.pencil_check_no_pressure", { points: stroke.pointCount });
    return t("illustration.pencil_check_pen", {
        points: stroke.pointCount,
        min: Math.round(stroke.minPressure * 100),
        max: Math.round(stroke.maxPressure * 100),
        tilt: Math.round(stroke.maxTilt * 100)
    });
}
