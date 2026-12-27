import clsx from "clsx";
import { useEffect, useRef } from "preact/hooks";

import { t } from "../../../services/i18n";
import ActionButton from "../../react/ActionButton";
import ColorPicker from "../../react/ColorPicker";
import FormTextBox from "../../react/FormTextBox";
import SegmentedChoice from "../../react/SegmentedChoice";
import Slider from "../../react/Slider";
import { createLayer, getPageSize, type Layer, MAX_LAYERS, MAX_NAME_LENGTH } from "./illustration_document";
import { type IllustrationSettings, SHAPE_FILLS, type ShapeFill } from "./illustration_settings";
import type IllustrationSurface from "./illustration_surface";
import type { SurfaceState } from "./illustration_surface";
import { isShape } from "./paint_geometry";

/** Colors that go together on the pages of a picture book, from dark to light by family. */
const PALETTE = [
    "#23324a", "#2b2b33", "#5c4033", "#8d6a4f", "#f3e3c8", "#c8553d", "#e9a6a0", "#e58f4e", "#f4c95d", "#fff3cf",
    "#2f5d50", "#7fa86a", "#a9c47f", "#4f9da6", "#8fb8d8", "#3d5a9c", "#7a5c99", "#d48bb0", "#8c8c94", "#ffffff"
];

interface IllustrationPanelProps {
    surface: IllustrationSurface;
    state: SurfaceState;
    settings: IllustrationSettings;
    onSettingsChange(changes: Partial<IllustrationSettings>): void;
}

/** The colors, the fill of shapes and the layers, beside the page. */
export default function IllustrationPanel({ surface, state, settings, onSettingsChange }: IllustrationPanelProps) {
    const { selectedItem, drawing, activeLayerId, tool } = state;
    const hasFill = selectedItem ? isShape(selectedItem) && selectedItem.brush !== "image" : tool === "shape";

    function setColor(name: "color" | "color2", color: string | null) {
        if (!color) return;
        onSettingsChange({ [name]: color });
        if (selectedItem && selectedItem.brush !== "image") surface.changeSelectedItem({ [name]: color }, name);
    }

    function setFill(fill: ShapeFill) {
        onSettingsChange({ fill });
        if (selectedItem) surface.fillSelectedShape(fill, settings.color2);
    }

    const pickerProps = {
        className: "illustration-colors",
        presets: PALETTE,
        tooltips: { set: t("illustration.set_color"), setCustom: t("illustration.custom_color") }
    };
    return (
        <div className="illustration-panel">
            {hasFill && (
                <section>
                    <h5>{t("illustration.fill")}</h5>
                    <SegmentedChoice
                        options={SHAPE_FILLS.map((fill) => ({ value: fill, label: t(`illustration.fill_${fill}`) }))}
                        currentValue={settings.fill}
                        onChange={setFill}
                    />
                </section>
            )}
            <section>
                <h5>{t("illustration.color")}</h5>
                <ColorPicker {...pickerProps} currentValue={settings.color} onChange={(color) => setColor("color", color)} />
            </section>
            {hasFill && settings.fill === "gradient" && (
                <section>
                    <h5>{t("illustration.color_end")}</h5>
                    <ColorPicker {...pickerProps} currentValue={settings.color2} onChange={(color) => setColor("color2", color)} />
                </section>
            )}
            <section>
                <div className="illustration-panel-title">
                    <h5>{t("illustration.layers")}</h5>
                    <ActionButton
                        icon="bx bx-plus"
                        text={t("illustration.layer_add")}
                        titlePosition="left"
                        disabled={drawing.layers.length >= MAX_LAYERS}
                        onClick={() => surface.addLayers([
                            createLayer(t("illustration.layer_number", { number: drawing.layers.length + 1 }))
                        ])}
                    />
                </div>
                {drawing.layers.toReversed().map((layer) => (
                    <LayerRow
                        key={layer.id}
                        surface={surface}
                        layer={layer}
                        state={state}
                        isActive={layer.id === activeLayerId}
                    />
                ))}
            </section>
        </div>
    );
}

interface LayerRowProps {
    surface: IllustrationSurface;
    layer: Layer;
    state: SurfaceState;
    isActive: boolean;
}

function LayerRow({ surface, layer, state, isActive }: LayerRowProps) {
    const thumbnailRef = useRef<HTMLCanvasElement>(null);
    const { layers, format } = state.drawing;
    const { w, h } = getPageSize(format);
    // Loaded pictures are painted without a new list of items, and then come with a new state.
    const hasPicture = layer.items.some(({ brush }) => brush === "image");
    useEffect(() => {
        if (thumbnailRef.current) surface.drawLayerThumbnail(thumbnailRef.current, layer.id);
    }, [ surface, layer.id, layer.items, format, hasPicture && state ]);

    return (
        <div className={clsx("illustration-layer", isActive && "active", !layer.visible && "hidden-layer")}>
            <div className="illustration-layer-row">
                <button
                    type="button"
                    className="illustration-layer-pick"
                    aria-pressed={isActive}
                    onClick={() => surface.setActiveLayer(layer.id)}
                >
                    <canvas ref={thumbnailRef} width={88} height={Math.round(88 * h / w)} aria-hidden="true" />
                    <span>{layer.name || t("illustration.layer_unnamed")}</span>
                </button>
                <ActionButton
                    icon={layer.visible ? "bx bx-show" : "bx bx-hide"}
                    text={t(layer.visible ? "illustration.layer_hide" : "illustration.layer_show")}
                    titlePosition="left"
                    onClick={() => surface.changeLayer(layer.id, { visible: !layer.visible })}
                />
            </div>
            {isActive && (
                <div className="illustration-layer-options">
                    <FormTextBox
                        currentValue={layer.name}
                        maxLength={MAX_NAME_LENGTH}
                        aria-label={t("illustration.layer_name")}
                        onBlur={(name) => {
                            if (name !== layer.name) surface.changeLayer(layer.id, { name });
                        }}
                    />
                    <label>
                        <span>{t("illustration.layer_opacity")}</span>
                        <Slider
                            value={layer.opacity * 100}
                            onChange={(percent) => surface.changeLayer(layer.id, { opacity: percent / 100 }, `opacity ${layer.id}`)}
                        />
                    </label>
                    <SegmentedChoice
                        options={[
                            { value: "source-over", label: t("illustration.blend_normal") },
                            { value: "multiply", label: t("illustration.blend_multiply") }
                        ]}
                        currentValue={layer.blend}
                        onChange={(blend) => surface.changeLayer(layer.id, { blend })}
                    />
                    <div className="illustration-layer-actions">
                        <ActionButton
                            icon="bx bx-up-arrow-alt"
                            text={t("illustration.layer_up")}
                            disabled={layer === layers[layers.length - 1]}
                            onClick={() => surface.moveLayer(layer.id, 1)}
                        />
                        <ActionButton
                            icon="bx bx-down-arrow-alt"
                            text={t("illustration.layer_down")}
                            disabled={layer === layers[0]}
                            onClick={() => surface.moveLayer(layer.id, -1)}
                        />
                        <ActionButton
                            icon="bx bx-trash"
                            text={t("illustration.layer_delete")}
                            disabled={layers.length === 1}
                            onClick={() => surface.removeLayer(layer.id)}
                        />
                    </div>
                </div>
            )}
        </div>
    );
}
