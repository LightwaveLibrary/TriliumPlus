import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PALM_GUARD_TIMES, PALM_REVERT_TIME, TAP_TIME } from "./input_tuning";
import PointerInput from "./pointer_input";

const START_VIEW = { x: 0, y: 0, zoom: 1 };

describe("PointerInput", () => {
    let canvas: HTMLCanvasElement;
    let input: PointerInput;
    let view = START_VIEW;
    let now = 0;
    let canFingerDraw = false;
    let log: string[] = [];

    beforeEach(() => {
        [ view, now, canFingerDraw, log ] = [ START_VIEW, 10_000, false, [] ];
        vi.spyOn(performance, "now").mockImplementation(() => now);
        canvas = document.createElement("canvas");
        canvas.setPointerCapture = () => undefined;
        input = new PointerInput(canvas, {
            canDraw: () => true,
            canFingerDraw: () => canFingerDraw,
            canTapUndo: () => true,
            getPalmGuardTime: () => PALM_GUARD_TIMES.normal,
            getView: () => view,
            setView: (next) => { view = next; },
            zoomAt: () => log.push("zoom"),
            onStart: () => log.push("start"),
            onMove: (points) => log.push(`move ${points.length}`),
            onEnd: () => log.push("end"),
            onCancel: () => log.push("cancel"),
            onHover: () => undefined,
            onUndo: () => log.push("undo")
        });
    });

    afterEach(() => {
        input.destroy();
        vi.restoreAllMocks();
    });

    let stamp = 0;
    function send(type: string, pointerType: string, pointerId: number, x = 0, y = 0) {
        const event = new MouseEvent(`pointer${type}`, { clientX: x, clientY: y });
        for (const [ key, value ] of Object.entries({ pointerType, pointerId, pressure: 0.5, timeStamp: ++stamp })) {
            Object.defineProperty(event, key, { value });
        }
        canvas.dispatchEvent(event);
        return event;
    }

    it("draws with a pencil and moves the page with a finger, or draws with it when that is allowed", () => {
        send("down", "pen", 1);
        send("move", "pen", 1, 10);
        send("up", "pen", 1);
        expect(log).toEqual([ "start", "move 1", "end" ]);

        now += PALM_GUARD_TIMES.normal + 1;
        log = [];
        send("down", "touch", 2);
        send("move", "touch", 2, 30, 40);
        send("up", "touch", 2);
        expect(log).toEqual([]);
        expect(view).toEqual({ x: 30, y: 40, zoom: 1 });

        canFingerDraw = true;
        send("down", "touch", 3);
        send("up", "touch", 3);
        expect(log).toEqual([ "start", "end" ]);
    });

    it("ignores a palm that lands during a stroke or soon after it", () => {
        send("down", "pen", 1);
        send("down", "touch", 2);
        send("move", "touch", 2, 100, 100);
        send("up", "pen", 1);
        now += PALM_GUARD_TIMES.normal - 1;
        send("down", "touch", 3);
        send("move", "touch", 3, 100, 100);
        expect(view).toEqual(START_VIEW);
        expect(input.isPenNear()).toBe(true);
        now += 2;
        expect(input.isPenNear()).toBe(false);
    });

    it("takes back what a palm did before the pencil came, unless it was long ago", () => {
        send("down", "touch", 2);
        send("move", "touch", 2, 50, 0);
        expect(view.x).toBe(50);
        send("down", "pen", 1, 20);
        expect(view).toEqual(START_VIEW);
        send("move", "touch", 2, 90, 0);
        expect(view).toEqual(START_VIEW);
        send("up", "pen", 1);
        send("up", "touch", 2);

        now += PALM_GUARD_TIMES.normal + 1;
        send("down", "touch", 4);
        send("move", "touch", 4, 50, 0);
        now += PALM_REVERT_TIME + 1;
        send("down", "pen", 1);
        expect(view.x).toBe(50);
    });

    it("undoes for a short tap with two fingers, but not for a pinch or a long press", () => {
        const tap = (duration: number, distance: number) => {
            now += 1000;
            log = [];
            send("down", "touch", 5, 0);
            send("down", "touch", 6, 100);
            send("move", "touch", 6, 100 + distance);
            now += duration;
            send("up", "touch", 5);
            send("up", "touch", 6);
            return log;
        };
        expect(tap(50, 0)).toEqual([ "undo" ]);
        expect(tap(50, 80)).toEqual([ "zoom" ]);
        expect(tap(TAP_TIME + 1, 0)).toEqual([]);
    });

    it("drops the copy of a move that Safari sends twice", () => {
        send("down", "pen", 1);
        const event = send("move", "pen", 1, 10);
        canvas.dispatchEvent(event);
        expect(log).toEqual([ "start", "move 1" ]);
    });
});
