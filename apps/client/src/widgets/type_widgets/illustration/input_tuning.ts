/**
 * The numbers that decide how drawing feels with a pencil, a palm and fingers, in one place to
 * tune after a test on a real tablet. The settings of the note offer the first three.
 */

/** How long after the last pencil event a new touch counts as a palm, in milliseconds. */
export const PALM_GUARD_TIMES = { short: 250, normal: 500, long: 1200 } as const;
export type PalmGuard = keyof typeof PALM_GUARD_TIMES;

/** The exponent applied to the pressure of the pencil: below 1 a light touch already draws dark. */
export const PRESSURE_CURVES = { light: 0.6, normal: 1, heavy: 1.6 } as const;
export type PressureFeel = keyof typeof PRESSURE_CURVES;

/** How much a new point is held back towards the last one, from 0 (raw) to `MAX_STEADINESS`. */
export const DEFAULT_STEADINESS = 0.2;
export const MAX_STEADINESS = 0.9;

/** How long a touch can have moved the page and still be taken back when a pencil lands. */
export const PALM_REVERT_TIME = 1000;
/** Points closer than this to the last one are left out, in CSS pixels. */
export const MIN_POINT_DISTANCE = 0.8;
/** The angles between the pencil and the page at which shading starts and is widest, in degrees. */
export const TILT_START = 52;
export const TILT_FULL = 24;

/** The longest two-finger tap that undoes, and how far a finger can slip during it. */
export const TAP_TIME = 300;
export const TAP_SLOP = 12;

/** How close to a handle a press has to be to take it, and to a line to select it, in CSS pixels. */
export const HANDLE_REACH = 22;
export const LINE_REACH = 14;
/** How far a press moves before it reshapes, so that a tap only selects. */
export const RESHAPE_SLOP = 5;
