import {
    clamp, DRAWING_BRUSHES, type DrawingBrush, readColor
} from "./illustration_document";
import {
    DEFAULT_STEADINESS, MAX_STEADINESS, PALM_GUARD_TIMES, type PalmGuard, PRESSURE_CURVES,
    type PressureFeel
} from "./input_tuning";
import { BRUSHES } from "./paint_geometry";

/** How a new shape is filled. */
export const SHAPE_FILLS = [ "flat", "gradient", "wash" ] as const;
export type ShapeFill = typeof SHAPE_FILLS[number];

/** The choices kept on this device, in the `illustrationSettings` option. */
export interface IllustrationSettings {
    /** The size of each brush in document units. */
    sizes: Record<DrawingBrush, number>;
    /** The opacity of each brush, and of new shapes, from 0 to 1. */
    opacities: Record<DrawingBrush | "shape", number>;
    color: string;
    /** The color that a gradient ends in. */
    color2: string;
    fill: ShapeFill;
    pressure: PressureFeel;
    steadiness: number;
    palmGuard: PalmGuard;
    fingerDrawing: boolean;
    twoFingerUndo: boolean;
    guides: boolean;
}

/** Reads the option, with the default in place of any value that is missing or unusable. */
export function parseSettings(raw: string | undefined): IllustrationSettings {
    let saved: Partial<Record<string, unknown>> = {};
    try {
        const value = JSON.parse(raw ?? "");
        if (typeof value === "object" && value !== null) saved = value;
    } catch {
        // An option that was never written, or a damaged one, gives the defaults.
    }
    const sizes = asRecord(saved.sizes);
    const opacities = asRecord(saved.opacities);
    const brushes = DRAWING_BRUSHES.map((brush) => {
        const [ min, max, initial ] = BRUSHES[brush].size ?? [ 1, 100, 20 ];
        return { brush, size: readNumber(sizes[brush], min, max, initial) };
    });
    return {
        sizes: Object.fromEntries(brushes.map(({ brush, size }) => [ brush, size ])) as IllustrationSettings["sizes"],
        opacities: Object.fromEntries([ ...DRAWING_BRUSHES, "shape" ].map((name) =>
            [ name, readNumber(opacities[name], 0.05, 1, 1) ])) as IllustrationSettings["opacities"],
        color: readColor(saved.color, "#2f3b52"),
        color2: readColor(saved.color2, "#f4c95d"),
        fill: readChoice(saved.fill, SHAPE_FILLS, "gradient"),
        pressure: readChoice(saved.pressure, Object.keys(PRESSURE_CURVES) as PressureFeel[], "normal"),
        steadiness: readNumber(saved.steadiness, 0, MAX_STEADINESS, DEFAULT_STEADINESS),
        palmGuard: readChoice(saved.palmGuard, Object.keys(PALM_GUARD_TIMES) as PalmGuard[], "normal"),
        fingerDrawing: saved.fingerDrawing === true,
        twoFingerUndo: saved.twoFingerUndo !== false,
        guides: saved.guides !== false
    };
}

function asRecord(value: unknown) {
    return (typeof value === "object" && value !== null ? value : {}) as Partial<Record<string, unknown>>;
}

function readNumber(value: unknown, min: number, max: number, fallback: number) {
    return typeof value === "number" && Number.isFinite(value) ? clamp(value, min, max) : fallback;
}

function readChoice<T extends string>(value: unknown, choices: readonly T[], fallback: T) {
    return choices.find((choice) => choice === value) ?? fallback;
}
