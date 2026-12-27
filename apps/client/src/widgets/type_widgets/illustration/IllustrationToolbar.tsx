import { useEffect, useRef, useState } from "preact/hooks";

import { t } from "../../../services/i18n";
import Button from "../../react/Button";
import { FormDropdownDivider, FormListHeader, FormListItem, FormListToggleableItem } from "../../react/FormList";
import { useTriliumEvent } from "../../react/hooks/events";
import OverlayControlGroup, {
    OverlayControlButton, OverlayControlDropdown, OverlayFullscreenButton, ZoomControls
} from "../../react/OverlayControlGroup";
import Slider from "../../react/Slider";
import {
    DRAWING_BRUSHES, type DrawingBrush, PAGE_FORMAT_NAMES, PAGE_FORMATS, type PaintItem, roundUnits
} from "./illustration_document";
import type { IllustrationSettings } from "./illustration_settings";
import type IllustrationSurface from "./illustration_surface";
import type { SurfaceState, Tool } from "./illustration_surface";
import { renderItems } from "./paint_engine";
import { BRUSHES, toMillimeters } from "./paint_geometry";

interface ControlProps {
    surface: IllustrationSurface;
    state: SurfaceState;
    settings: IllustrationSettings;
    onSettingsChange(changes: Partial<IllustrationSettings>): void;
}

/** The tools that are not brushes, with their icons. */
const OTHER_TOOLS: { tool: Exclude<Tool, DrawingBrush>, icon: string }[] = [
    { tool: "shape", icon: "bx-shape-circle" },
    { tool: "reshape", icon: "bx-vector" },
    { tool: "pick", icon: "bxs-eyedropper" }
];

/** The tools down the side of the page. Each brush shows a stroke that it painted. */
export function ToolRail({ tool, onToolChange }: { tool: Tool, onToolChange(tool: Tool): void }) {
    return (
        <OverlayControlGroup vertical className="illustration-tools">
            {DRAWING_BRUSHES.map((brush) => (
                <OverlayControlButton
                    key={brush}
                    text={<><BrushPreview brush={brush} /><span>{t(`illustration.tool_${brush}`)}</span></>}
                    active={tool === brush}
                    onClick={() => onToolChange(brush)}
                />
            ))}
            {OTHER_TOOLS.map(({ tool: otherTool, icon }) => (
                <OverlayControlButton
                    key={otherTool}
                    icon={icon}
                    text={<span>{t(`illustration.tool_${otherTool}`)}</span>}
                    active={tool === otherTool}
                    onClick={() => onToolChange(otherTool)}
                />
            ))}
        </OverlayControlGroup>
    );
}

/** The sizes that make the sample strokes tell the brushes apart. */
const PREVIEW_SIZES: Record<DrawingBrush, number> = {
    pencil: 34, watercolor: 120, gouache: 100, ink: 46, eraser: 66
};
const PREVIEW_SCALE = 0.3;
const PREVIEW_REGION = { x: 0, y: 0, w: 180, h: 78 };

function BrushPreview({ brush }: { brush: DrawingBrush }) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [ themeChanges, setThemeChanges ] = useState(0);
    useTriliumEvent("themeChanged", () => setThemeChanges((count) => count + 1));

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d");
        if (!canvas || !ctx) return;
        const pts = Array.from({ length: 30 }, (_, i) => {
            const u = i / 29;
            return [ 70 + 460 * u, 130 + 62 * Math.sin(u * 6.6), 0.12 + 0.75 * Math.sin(Math.PI * u), 0 ];
        }).flat();
        const digits = getComputedStyle(canvas).color.match(/\d+/g)?.slice(0, 3) ?? [ 0, 0, 0 ];
        const color = `#${digits.map((v) => Number(v).toString(16).padStart(2, "0")).join("")}`;
        const sample: PaintItem = { brush, color, size: PREVIEW_SIZES[brush], pts, opacity: 1, seed: 3 };
        // The eraser shows as what it takes out of a wider line.
        const items: PaintItem[] = brush === "eraser" ? [ { ...sample, brush: "ink", size: 90 }, sample ] : [ sample ];
        renderItems(ctx, items, PREVIEW_SCALE, PREVIEW_REGION);
    }, [ brush, themeChanges ]);

    return (
        <canvas ref={canvasRef} width={PREVIEW_REGION.w} height={PREVIEW_REGION.h} aria-hidden="true" />
    );
}

interface ToolbarProps extends ControlProps {
    isPanelShown: boolean;
    onPanelToggle(): void;
    onImport(): void;
    onExport(): void;
    onSettings(): void;
    onTutorial(): void;
}

/** Undo, the panel and the menu, at the top of the page. */
export function IllustrationToolbar({
    surface, state, settings, onSettingsChange, isPanelShown, onPanelToggle, onImport, onExport, onSettings,
    onTutorial
}: ToolbarProps) {
    return (
        <OverlayControlGroup className="illustration-toolbar" titlePosition="bottom">
            <OverlayControlButton
                title={t("illustration.undo")}
                icon="bx-undo"
                disabled={!state.canUndo}
                onClick={() => surface.undo()}
            />
            <OverlayControlButton
                title={t("illustration.redo")}
                icon="bx-redo"
                disabled={!state.canRedo}
                onClick={() => surface.redo()}
            />
            <OverlayControlButton
                title={t("illustration.panel")}
                icon="bx-layer"
                active={isPanelShown}
                onClick={onPanelToggle}
            />
            <OverlayControlDropdown title={t("common.more_actions")} icon="bx-dots-vertical-rounded">
                <FormListItem icon="bx bx-import" onClick={onImport}>{t("illustration.import")}</FormListItem>
                <FormListItem icon="bx bx-export" onClick={onExport}>{t("illustration.export")}</FormListItem>
                <FormListHeader text={t("illustration.page_size")} />
                {PAGE_FORMAT_NAMES.map((format) => (
                    <FormListItem
                        key={format}
                        checked={format === state.drawing.format}
                        description={t("illustration.format_size", {
                            width: PAGE_FORMATS[format].width, height: PAGE_FORMATS[format].height
                        })}
                        onClick={() => surface.setFormat(format)}
                    >
                        {t(`illustration.format_${format}`)}
                    </FormListItem>
                ))}
                <FormDropdownDivider />
                <FormListToggleableItem
                    icon="bx bx-crop"
                    title={t("illustration.guides")}
                    currentValue={settings.guides}
                    onChange={(guides) => onSettingsChange({ guides })}
                />
                <FormListItem icon="bx bx-cog" onClick={onSettings}>{t("illustration.settings")}</FormListItem>
                <FormListItem icon="bx bx-play-circle" onClick={onTutorial}>{t("illustration.tutorial")}</FormListItem>
            </OverlayControlDropdown>
        </OverlayControlGroup>
    );
}

interface ViewControlsProps {
    surface: IllustrationSurface;
    /** The CSS pixels per document unit. */
    zoom: number;
    isFullscreen: boolean;
    onFullscreenToggle(): void;
}

export function ViewControls({ surface, zoom, isFullscreen, onFullscreenToggle }: ViewControlsProps) {
    return (
        <OverlayControlGroup className="illustration-view-controls" placement="bottom-end">
            <OverlayControlButton
                title={t("illustration.fit_page")}
                icon="bx-expand-alt"
                onClick={() => surface.fitPage()}
            />
            <ZoomControls
                percent={zoom * 100}
                onZoomOut={() => surface.zoomBy(1 / ZOOM_STEP)}
                onZoomIn={() => surface.zoomBy(ZOOM_STEP)}
                onReset={() => surface.zoomBy(1 / zoom)}
            />
            <OverlayFullscreenButton isFullscreen={isFullscreen} onToggle={onFullscreenToggle} />
        </OverlayControlGroup>
    );
}

const ZOOM_STEP = 1.25;

/** What can be done with the item picked by the reshape tool. */
export function SelectionBar({ surface, item }: { surface: IllustrationSurface, item: PaintItem | undefined }) {
    const itemHint = item?.brush === "image" ? "illustration.reshape_picture" : "illustration.reshape_item";
    return (
        <div className="illustration-selection-bar" role="status">
            <span>{t(item ? itemHint : "illustration.reshape_hint")}</span>
            {item && (
                <>
                    <Button size="small" text={t("illustration.duplicate")} onClick={() => surface.duplicateSelectedItem()} />
                    <Button size="small" text={t("illustration.delete")} onClick={() => surface.deleteSelectedItem()} />
                    <Button size="small" text={t("illustration.done")} onClick={() => surface.select(undefined)} />
                </>
            )}
        </div>
    );
}

/** The size and the opacity of the selected item, or of the next stroke or shape. */
export function BrushSliders({ surface, state, settings, onSettingsChange }: ControlProps) {
    const { selectedItem, tool } = state;
    const toolBrush = DRAWING_BRUSHES.find((brush) => brush === tool);
    const target = toolBrush ?? (tool === "shape" ? "shape" : undefined);
    if (!selectedItem && !target) return undefined;

    const range = selectedItem ? BRUSHES[selectedItem.brush].size : toolBrush && BRUSHES[toolBrush].size;
    const size = selectedItem?.size ?? (toolBrush ? settings.sizes[toolBrush] : 0);
    const opacity = selectedItem?.opacity ?? (target ? settings.opacities[target] : 1);

    function setSize(position: number) {
        if (!range) return;
        const next = roundUnits(range[0] * (range[1] / range[0]) ** (position / 100));
        if (selectedItem) {
            surface.changeSelectedItem({ size: next }, "size");
        } else if (toolBrush) {
            onSettingsChange({ sizes: { ...settings.sizes, [toolBrush]: next } });
            surface.previewBrushSize();
        }
    }

    function setOpacity(percent: number) {
        const next = percent / 100;
        if (selectedItem) surface.changeSelectedItem({ opacity: next }, "opacity");
        else if (target) onSettingsChange({ opacities: { ...settings.opacities, [target]: next } });
    }

    return (
        <div className="illustration-sliders">
            {range && (
                <label>
                    <span>{t("illustration.size")}</span>
                    <Slider
                        value={100 * Math.log(size / range[0]) / Math.log(range[1] / range[0])}
                        step={0.5}
                        onChange={setSize}
                    />
                    <output>{t("illustration.size_value", { size: toMillimeters(size).toFixed(size < 60 ? 1 : 0) })}</output>
                </label>
            )}
            {tool !== "eraser" && (
                <label>
                    <span>{t("illustration.opacity")}</span>
                    <Slider value={opacity * 100} min={5} onChange={setOpacity} />
                    <output>{Math.round(opacity * 100)}%</output>
                </label>
            )}
        </div>
    );
}
