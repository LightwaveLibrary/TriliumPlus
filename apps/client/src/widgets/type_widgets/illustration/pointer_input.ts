import { PALM_REVERT_TIME, TAP_SLOP, TAP_TIME } from "./input_tuning";

/** A point of a press, in CSS pixels from the corner of the canvas. */
export interface SurfacePoint {
    x: number;
    y: number;
    pointerType: string;
    /** From 0 to 1. A mouse and a finger report a constant. */
    pressure: number;
    /** The angle between the pencil and the page in degrees: 90 is upright. */
    angle: number;
    /** When the point was made, in milliseconds. */
    at: number;
}

interface View {
    x: number;
    y: number;
    zoom: number;
}

interface PointerCallbacks {
    canDraw(): boolean;
    canFingerDraw(): boolean;
    canTapUndo(): boolean;
    /** How long after the last pencil event a new touch counts as a palm, in milliseconds. */
    getPalmGuardTime(): number;
    getView(): View;
    setView(view: View): void;
    zoomAt(x: number, y: number, factor: number): void;
    onStart(points: SurfacePoint[]): void;
    onMove(points: SurfacePoint[]): void;
    onEnd(): void;
    onCancel(): void;
    /** The pencil or the mouse is over the canvas, or left it. */
    onHover(position: { x: number, y: number } | undefined): void;
    onUndo(): void;
}

interface Touch {
    x: number;
    y: number;
    startX: number;
    startY: number;
}

/**
 * Tells a pencil, a palm, fingers and a mouse apart on `canvas`.
 *
 * A pencil draws. One finger moves the page or draws, two fingers move and zoom it, and a short tap
 * with two undoes. The palm rules are those of handwriting notes: a touch that lands while a pencil
 * is near, or that is down when one comes near, is a palm until it lifts, and the move or the zoom
 * it made is taken back.
 */
export default class PointerInput {

    private readonly listeners = new AbortController();
    private readonly touches = new Map<number, Touch>();
    private readonly palms = new Set<number>();
    /** The pointer that draws or moves the page. */
    private active: { id: number, type: string, isPanning: boolean, x: number, y: number } | undefined;
    private lastPenAt = -Infinity;
    /** When the first finger of the current touch landed, and the view it found. */
    private touchStart: { at: number, view: View } | undefined;
    /** When the second finger landed, while the two can still be a tap. */
    private tapStart: number | undefined;
    private pinch: { x: number, y: number, distance: number } | undefined;
    private lastMove = "";

    constructor(private readonly canvas: HTMLCanvasElement, private readonly callbacks: PointerCallbacks) {
        const { signal } = this.listeners;
        canvas.addEventListener("pointerdown", (e) => this.onPointerDown(e), { signal });
        canvas.addEventListener("pointermove", (e) => this.onPointerMove(e), { signal });
        canvas.addEventListener("pointerup", (e) => this.onPointerEnd(e), { signal });
        canvas.addEventListener("pointercancel", (e) => this.onPointerEnd(e), { signal });
        canvas.addEventListener("pointerleave", () => callbacks.onHover(undefined), { signal });
        canvas.addEventListener("contextmenu", (e) => e.preventDefault(), { signal });
        canvas.addEventListener("wheel", (e) => this.onWheel(e), { signal, passive: false });
        // iPadOS gives short pencil strokes to Scribble unless the touch is canceled.
        canvas.addEventListener("touchstart", (e) => e.preventDefault(), { signal, passive: false });
        canvas.addEventListener("gesturestart", (e) => e.preventDefault(), { signal });
    }

    destroy() {
        this.listeners.abort();
    }

    /** Whether a new touch counts as a palm. */
    isPenNear() {
        return this.active?.type === "pen"
            || performance.now() - this.lastPenAt < this.callbacks.getPalmGuardTime();
    }

    private onPointerDown(e: PointerEvent) {
        this.notePen(e);
        if (e.pointerType === "touch" && !this.startTouch(e)) return;
        if (this.active) return;
        this.capture(e);
        const [ point ] = this.getPoints(e);
        const { canDraw, canFingerDraw } = this.callbacks;
        const isPanning = !canDraw() || e.button === 1 || (e.pointerType === "touch" && !canFingerDraw());
        this.active = { id: e.pointerId, type: e.pointerType, isPanning, x: point.x, y: point.y };
        if (!isPanning) this.callbacks.onStart([ point ]);
    }

    /** Takes note of a finger. Returns whether it can act on its own. */
    private startTouch(e: PointerEvent) {
        if (this.isPenNear() || this.palms.size) {
            this.palms.add(e.pointerId);
            return false;
        }
        const { x, y } = this.getPosition(e);
        const now = performance.now();
        if (!this.touches.size) this.touchStart = { at: now, view: this.callbacks.getView() };
        this.touches.set(e.pointerId, { x, y, startX: x, startY: y });
        this.capture(e);
        if (this.touches.size > 2) {
            this.rejectTouches();
            return false;
        }
        if (this.touches.size < 2) return true;
        this.cancelTouchGesture();
        const isQuick = !!this.touchStart && now - this.touchStart.at < TAP_TIME;
        this.tapStart = isQuick && this.callbacks.canTapUndo() ? now : undefined;
        this.pinch = this.measurePinch();
        return false;
    }

    private onPointerMove(e: PointerEvent) {
        // Safari on iPadOS sends the same move twice while an Apple Pencil moves.
        const move = `${e.pointerId} ${e.timeStamp} ${e.clientX} ${e.clientY}`;
        if (move === this.lastMove) return;
        this.lastMove = move;
        this.notePen(e);
        if (this.palms.has(e.pointerId)) return;
        const { x, y } = this.getPosition(e);
        this.callbacks.onHover(e.pointerType === "touch" ? undefined : { x, y });

        const touch = this.touches.get(e.pointerId);
        if (touch) {
            Object.assign(touch, { x, y });
            if (Math.hypot(x - touch.startX, y - touch.startY) > TAP_SLOP) this.tapStart = undefined;
            if (this.pinch) {
                if (this.tapStart === undefined) this.followPinch(this.pinch);
                return;
            }
        }
        const { active } = this;
        if (active?.id !== e.pointerId) return;
        if (!active.isPanning) {
            this.callbacks.onMove(this.getPoints(e));
            return;
        }
        this.moveView(x - active.x, y - active.y);
        Object.assign(active, { x, y });
    }

    private onPointerEnd(e: PointerEvent) {
        this.notePen(e);
        if (this.palms.delete(e.pointerId)) return;
        const isCanceled = e.type === "pointercancel";
        if (isCanceled && this.touches.has(e.pointerId)) {
            // The system took the touch over, as it does for a palm.
            this.rejectTouches(true);
            this.palms.delete(e.pointerId);
            return;
        }
        this.touches.delete(e.pointerId);
        if (this.pinch) {
            if (this.touches.size) return;
            const { tapStart } = this;
            this.pinch = this.tapStart = undefined;
            if (tapStart !== undefined && performance.now() - tapStart < TAP_TIME) this.callbacks.onUndo();
            return;
        }
        if (this.active?.id !== e.pointerId) return;
        const { isPanning } = this.active;
        this.active = undefined;
        if (isPanning) return;
        if (isCanceled) this.callbacks.onCancel();
        else this.callbacks.onEnd();
    }

    private onWheel(e: WheelEvent) {
        e.preventDefault();
        e.stopPropagation();
        const { x, y } = this.getPosition(e);
        if (e.ctrlKey || e.metaKey) this.callbacks.zoomAt(x, y, Math.exp(-e.deltaY * 0.01));
        else this.moveView(-e.deltaX, -e.deltaY);
    }

    private notePen(e: PointerEvent) {
        if (e.pointerType !== "pen") return;
        this.lastPenAt = performance.now();
        if (this.touches.size) this.rejectTouches();
    }

    /** Makes the touches that are down palms, and takes back what they did to the view. */
    private rejectTouches(always = false) {
        this.cancelTouchGesture();
        const { touchStart } = this;
        if (touchStart && (always || performance.now() - touchStart.at < PALM_REVERT_TIME)) {
            this.callbacks.setView(touchStart.view);
        }
        for (const id of this.touches.keys()) this.palms.add(id);
        this.touches.clear();
        this.touchStart = this.tapStart = this.pinch = undefined;
    }

    private cancelTouchGesture() {
        if (this.active?.type !== "touch") return;
        const { isPanning } = this.active;
        this.active = undefined;
        if (!isPanning) this.callbacks.onCancel();
    }

    private measurePinch() {
        const [ a, b ] = this.touches.values();
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
    }

    private followPinch(from: { x: number, y: number, distance: number }) {
        if (this.touches.size < 2) return;
        const to = this.measurePinch();
        this.moveView(to.x - from.x, to.y - from.y);
        this.callbacks.zoomAt(to.x, to.y, to.distance / (from.distance || 1));
        this.pinch = to;
    }

    private moveView(dx: number, dy: number) {
        const { x, y, zoom } = this.callbacks.getView();
        this.callbacks.setView({ x: x + dx, y: y + dy, zoom });
    }

    private capture(e: PointerEvent) {
        try {
            this.canvas.setPointerCapture(e.pointerId);
        } catch {
            // The pointer was lifted before the event arrived.
        }
    }

    private getPosition(e: MouseEvent) {
        const { left, top } = this.canvas.getBoundingClientRect();
        return { x: e.clientX - left, y: e.clientY - top };
    }

    /** The points of an event. One event can carry several, as a pencil reports faster than the screen draws. */
    private getPoints(e: PointerEvent): SurfacePoint[] {
        const events = e.type === "pointermove" ? e.getCoalescedEvents?.() ?? [] : [];
        return (events.length ? events : [ e ]).map((event) => ({
            ...this.getPosition(event),
            pointerType: e.pointerType,
            pressure: event.pressure,
            angle: getPencilAngle(event),
            at: event.timeStamp
        }));
    }

}

function getPencilAngle(e: PointerEvent) {
    if (e.altitudeAngle !== undefined) return e.altitudeAngle * 180 / Math.PI;
    const toSlope = (tilt: number) => Math.tan((tilt || 0) * Math.PI / 180);
    return 90 - Math.atan(Math.hypot(toSlope(e.tiltX), toSlope(e.tiltY))) * 180 / Math.PI;
}
