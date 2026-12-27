import "./Illustration.css";

import { ILLUSTRATION_FORMAT_VERSION } from "@triliumnext/commons/src/lib/illustration.js";
import clsx from "clsx";
import type { TargetedKeyboardEvent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

import { t } from "../../../services/i18n";
import toast from "../../../services/toast";
import Admonition from "../../react/Admonition";
import Button from "../../react/Button";
import FormFileUpload from "../../react/FormFileUpload";
import { useSpacedUpdate } from "../../react/hooks/dom";
import { useEditorSpacedUpdate } from "../../react/hooks/editor";
import { useEffectiveReadOnly } from "../../react/hooks/note_context";
import { useTriliumOption } from "../../react/hooks/options";
import LinkButton from "../../react/LinkButton";
import { useNoteFullscreen } from "../helpers/note_fullscreen";
import { TypeWidgetProps } from "../type_widget";
import { createLayer, type Drawing, readDrawing, writeDrawing } from "./illustration_document";
import { attachPictures, getPreviewRow } from "./illustration_files";
import { IMPORT_ACCEPT, type ImportedFile } from "./illustration_import";
import { type IllustrationSettings, parseSettings } from "./illustration_settings";
import IllustrationSurface, { type SurfaceState } from "./illustration_surface";
import { ExportDialog, ImportDialog, SettingsDialog, TutorialDialog } from "./IllustrationDialogs";
import IllustrationPanel from "./IllustrationPanel";
import { BrushSliders, IllustrationToolbar, SelectionBar, ToolRail, ViewControls } from "./IllustrationToolbar";
import { loadPictures } from "./paint_engine";

/** Why the note is shown without being saved. */
type ContentProblem = "newer" | "unreadable";

type OpenDialog = { kind: "import", file: File } | { kind: "export" } | { kind: "settings" }
    | { kind: "tutorial" };

/** The width of the note from which the panel is open at first, in CSS pixels. */
const PANEL_WIDTH_THRESHOLD = 900;

/** An illustration note: a page to draw on with brushes and layers, for picture books. */
export default function Illustration({ note, noteContext }: TypeWidgetProps) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const controlsRef = useRef<HTMLDivElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [ container, setContainer ] = useState<HTMLDivElement | null>(null);
    const [ isFullscreen, isPageFullscreen, toggleFullscreen ] = useNoteFullscreen(container, note?.noteId);
    const surfaceRef = useRef<IllustrationSurface | undefined>(undefined);
    const [ state, setState ] = useState<SurfaceState>();
    const [ settings, changeSettings ] = useIllustrationSettings();
    const [ dialog, setDialog ] = useState<OpenDialog>();
    const [ isPanelShown, setPanelShown ] = useState(false);
    const [ problem, setProblemState ] = useState<ContentProblem>();
    /** The same as `problem`, for a save that runs before the next render. */
    const problemRef = useRef(problem);
    const isReadOnly = useEffectiveReadOnly(note, noteContext) || !!problem;
    /** The drawing that was loaded before the surface exists. */
    const pendingDrawingRef = useRef<Drawing | undefined>(undefined);

    function setProblem(next: ContentProblem | undefined) {
        problemRef.current = next;
        setProblemState(next);
    }

    const spacedUpdate = useEditorSpacedUpdate({
        note,
        noteContext,
        noteType: "code",
        getData() {
            const surface = surfaceRef.current;
            if (!surface || problemRef.current) return undefined;
            return {
                content: writeDrawing(surface.getDrawing()),
                attachments: [ getPreviewRow(surface.exportPreview()) ]
            };
        },
        onContentChange(content) {
            const { drawing, problem: nextProblem } = openContent(content);
            setProblem(nextProblem);
            pendingDrawingRef.current = drawing;
            surfaceRef.current?.load(drawing);
            void loadPictures(drawing.layers).then(() => surfaceRef.current?.showPictures(drawing));
        }
    });

    useEffect(() => {
        if (!canvasRef.current) return;
        const drawing = pendingDrawingRef.current ?? createBlankDrawing();
        const surface = new IllustrationSurface(canvasRef.current, drawing, settings, {
            // Each change postpones the save, so that it runs once drawing pauses.
            onChange: () => {
                spacedUpdate.resetUpdateTimer();
                spacedUpdate.scheduleUpdate();
            },
            onStateChange: setState,
            onSettingsChange: changeSettings,
            onHiddenLayer: (name) => toast.showMessage(t("illustration.layer_hidden", { name }))
        });
        surfaceRef.current = surface;
        setPanelShown(canvasRef.current.clientWidth >= PANEL_WIDTH_THRESHOLD);
        return () => {
            pendingDrawingRef.current = surface.getDrawing();
            surface.destroy();
            surfaceRef.current = undefined;
        };
    }, [ spacedUpdate ]);

    useEffect(() => surfaceRef.current?.setSettings(settings), [ settings ]);
    useEffect(() => surfaceRef.current?.setReadOnly(isReadOnly), [ isReadOnly ]);
    usePalmGuard(controlsRef, () => !!surfaceRef.current?.isPenNear());

    /** Adds what an import holds, or replaces the drawing with it. */
    async function importFile(imported: ImportedFile, isReplacing: boolean) {
        const surface = surfaceRef.current;
        if (!surface || !note) return;
        const current = surface.getDrawing();
        const format = isReplacing ? imported.format ?? current.format : current.format;
        const layers = await attachPictures(note.noteId, await imported.getLayers(format));
        await loadPictures(layers);
        // Another note or another version of this one was opened during the import.
        if (surface !== surfaceRef.current || surface.getDrawing() !== current) return;
        if (isReplacing) surface.replaceDrawing({ format, layers });
        else surface.addLayers(layers, true);
        if (imported.kind === "picture") surface.selectFirstItem(layers[0].id);
    }

    function openDialog(next: OpenDialog) {
        // Dialogs open on the page, which an element shown on the whole screen covers.
        if (isFullscreen && !isPageFullscreen) toggleFullscreen();
        setDialog(next);
    }

    function openImport(files: FileList | null | undefined) {
        const file = files?.[0];
        if (file && !isReadOnly) openDialog({ kind: "import", file });
    }

    function onKeyDown(e: TargetedKeyboardEvent<HTMLDivElement>) {
        const surface = surfaceRef.current;
        if (!surface || isReadOnly || dialog || isTextInput(e.target)) return;
        const key = e.key.toLowerCase();
        const hasModifier = (e.ctrlKey || e.metaKey) && !e.altKey;
        if (hasModifier && key === "z") {
            if (e.shiftKey) surface.redo();
            else surface.undo();
        } else if (hasModifier && key === "y") {
            surface.redo();
        } else if (state?.selectedItem && (key === "delete" || key === "backspace")) {
            surface.deleteSelectedItem();
        } else if (state?.selectedItem && key === "escape") {
            surface.select(undefined);
        } else {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
    }

    const surface = surfaceRef.current;
    return (
        <div
            ref={setContainer}
            className={clsx("illustration-container", isPageFullscreen && "illustration-page-fullscreen")}
            tabIndex={-1}
            onKeyDown={onKeyDown}
            onDragOver={(e) => {
                if (!isReadOnly && e.dataTransfer?.types.includes("Files")) e.preventDefault();
            }}
            onDrop={(e) => {
                if (isReadOnly || !e.dataTransfer?.files.length) return;
                e.preventDefault();
                e.stopPropagation();
                openImport(e.dataTransfer.files);
            }}
        >
            <div className="illustration-stage">
                <canvas
                    ref={canvasRef}
                    className="illustration-page"
                    data-tool={isReadOnly ? "pan" : state?.tool}
                    onPointerDown={() => container?.focus({ preventScroll: true })}
                />

                <div
                    ref={controlsRef}
                    className={clsx("illustration-controls", isPanelShown && "illustration-panel-shown")}
                >
                    {state && surface && !isReadOnly && (
                        <>
                            <div className="illustration-tool-column">
                                <ToolRail tool={state.tool} onToolChange={(tool) => surface.setTool(tool)} />
                                <LinkButton
                                    className="illustration-tutorial-link"
                                    text={t("illustration.tutorial")}
                                    onClick={() => openDialog({ kind: "tutorial" })}
                                />
                            </div>
                            <IllustrationToolbar
                                surface={surface}
                                state={state}
                                settings={settings}
                                onSettingsChange={changeSettings}
                                isPanelShown={isPanelShown}
                                onPanelToggle={() => setPanelShown(!isPanelShown)}
                                onImport={() => fileInputRef.current?.click()}
                                onExport={() => openDialog({ kind: "export" })}
                                onSettings={() => openDialog({ kind: "settings" })}
                                onTutorial={() => openDialog({ kind: "tutorial" })}
                            />
                            {isPanelShown && (
                                <IllustrationPanel
                                    surface={surface}
                                    state={state}
                                    settings={settings}
                                    onSettingsChange={changeSettings}
                                />
                            )}
                            <div className="illustration-bottom">
                                {state.tool === "reshape" && (
                                    <SelectionBar surface={surface} item={state.selectedItem} />
                                )}
                                <BrushSliders
                                    surface={surface}
                                    state={state}
                                    settings={settings}
                                    onSettingsChange={changeSettings}
                                />
                            </div>
                        </>
                    )}
                    {state && surface && (
                        <ViewControls
                            surface={surface}
                            zoom={state.zoom}
                            isFullscreen={isFullscreen}
                            onFullscreenToggle={toggleFullscreen}
                        />
                    )}
                    {problem && (
                        <Admonition type="warning" className="illustration-problem">
                            <p>{t(problem === "newer" ? "illustration.newer_version" : "illustration.unreadable")}</p>
                            {problem === "unreadable" && (
                                <Button
                                    text={t("illustration.start_blank")}
                                    size="small"
                                    onClick={() => setProblem(undefined)}
                                />
                            )}
                        </Admonition>
                    )}
                </div>
            </div>

            <FormFileUpload
                inputRef={fileInputRef}
                hidden
                accept={IMPORT_ACCEPT}
                clearAfterChange
                onChange={openImport}
            />
            {dialog?.kind === "import" && (
                <ImportDialog file={dialog.file} onImport={importFile} onClose={() => setDialog(undefined)} />
            )}
            {dialog?.kind === "export" && state && (
                <ExportDialog
                    drawing={state.drawing}
                    title={note?.title ?? ""}
                    onClose={() => setDialog(undefined)}
                />
            )}
            {dialog?.kind === "settings" && (
                <SettingsDialog
                    settings={settings}
                    lastStroke={state?.lastStroke}
                    onChange={changeSettings}
                    onClose={() => setDialog(undefined)}
                />
            )}
            {dialog?.kind === "tutorial" && <TutorialDialog onClose={() => setDialog(undefined)} />}
        </div>
    );
}

/** The drawing in the content of a note, and what keeps it from being saved again. */
export function openContent(content: string): { drawing: Drawing, problem?: ContentProblem } {
    if (!content.trim()) return { drawing: createBlankDrawing() };
    try {
        const { drawing, version } = readDrawing(content);
        const problem = version > ILLUSTRATION_FORMAT_VERSION ? "newer" : undefined;
        return { drawing: drawing.layers.length ? drawing : createBlankDrawing(drawing.format), problem };
    } catch {
        return { drawing: createBlankDrawing(), problem: "unreadable" };
    }
}

function createBlankDrawing(format: Drawing["format"] = "square"): Drawing {
    return {
        format,
        layers: [ createLayer(t("illustration.color")), createLayer(t("illustration.layer_first")) ]
    };
}

/** The settings of this device, saved once they stop changing. */
function useIllustrationSettings() {
    const [ saved, save ] = useTriliumOption("illustrationSettings");
    const [ settings, setSettings ] = useState(() => parseSettings(saved));
    const settingsRef = useRef(settings);
    const spacedUpdate = useSpacedUpdate(() => save(JSON.stringify(settingsRef.current)));
    useEffect(() => () => void spacedUpdate.updateNowIfNecessary(), [ spacedUpdate ]);

    function change(changes: Partial<IllustrationSettings>) {
        const names = Object.keys(changes) as (keyof IllustrationSettings)[];
        if (names.every((name) => changes[name] === settingsRef.current[name])) return;
        settingsRef.current = { ...settingsRef.current, ...changes };
        setSettings(settingsRef.current);
        spacedUpdate.scheduleUpdate();
    }
    const changeRef = useRef(change);
    return [ settings, changeRef.current ] as const;
}

/** Keeps a palm that rests on the controls while a pencil draws from pressing anything there. */
function usePalmGuard(ref: { current: HTMLElement | null }, isPenNear: () => boolean) {
    const isPenNearRef = useRef(isPenNear);
    isPenNearRef.current = isPenNear;
    useEffect(() => {
        const element = ref.current;
        if (!element) return;
        // A touch that is canceled makes neither a click nor a move of a slider.
        const onTouchStart = (e: TouchEvent) => {
            if (!isPenNearRef.current()) return;
            const isPencil = [ ...e.changedTouches ].some((touch) =>
                "touchType" in touch && touch.touchType === "stylus");
            if (isPencil) return;
            e.preventDefault();
            e.stopPropagation();
        };
        element.addEventListener("touchstart", onTouchStart, { capture: true, passive: false });
        return () => element.removeEventListener("touchstart", onTouchStart, { capture: true });
    }, []);
}

function isTextInput(target: EventTarget | null) {
    return target instanceof HTMLInputElement && target.type === "text";
}
