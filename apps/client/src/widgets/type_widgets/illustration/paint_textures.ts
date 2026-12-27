import { clamp } from "./illustration_document";
import { smoothstep } from "./paint_geometry";

/** The pictures that the brushes paint with. They are drawn from fixed seeds on first use. */
export interface PaintTextures {
    /** Their opacity is how much paint the paper takes away. */
    paper: HTMLCanvasElement;
    pigment: HTMLCanvasElement;
    chalk: HTMLCanvasElement;
    /** Lighter and darker blotches. */
    tone: HTMLCanvasElement;
    pencilStamp: HTMLCanvasElement;
    watercolorStamp: HTMLCanvasElement;
    /** Bristles, from a dry touch to a loaded brush. The stamp turns with the stroke. */
    gouacheStamps: HTMLCanvasElement[];
}

let textures: PaintTextures | undefined;

export function getTextures(): PaintTextures {
    textures ??= {
        paper: drawNoise(512, [ [ 170, 1 ], [ 85, 0.8 ], [ 32, 0.3 ] ], 1, 0,
            (v) => [ 0, 0.74 * (1 - smoothstep(0.34, 0.6, v)) ]),
        pigment: drawNoise(1024, [ [ 5, 1.5 ], [ 13, 0.9 ], [ 40, 0.35 ], [ 256, 0.45 ] ], 2, 900,
            (v) => [ 0, 0.62 * smoothstep(0.32, 0.72, v) ]),
        chalk: drawNoise(512, [ [ 128, 1 ], [ 48, 0.7 ] ], 3, 0,
            (v) => [ 0, 0.42 * (1 - smoothstep(0.24, 0.42, v)) ]),
        tone: drawNoise(1024, [ [ 9, 1 ], [ 40, 0.8 ], [ 150, 0.5 ] ], 4, 400,
            (v) => [ v > 0.5 ? 255 : 0, Math.abs(v - 0.5) * 0.5 ]),
        pencilStamp: drawStamp(64, 5, drawPencilStamp),
        watercolorStamp: drawStamp(256, 6, drawWatercolorStamp),
        gouacheStamps: [ 90, 210, 520 ].map((count, load) => drawStamp(128, 7 + load,
            (ctx, r, random) => drawBristles(ctx, r, random, count, load)))
    };
    return textures;
}

export function createCanvas(width: number, height: number) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(width));
    canvas.height = Math.max(1, Math.ceil(height));
    return canvas;
}

/** The 2D context of `canvas`, which a device short of canvas memory does not give. */
export function getContext(canvas: HTMLCanvasElement, options?: CanvasRenderingContext2DSettings) {
    const context = canvas.getContext("2d", options);
    if (!context) throw new Error("The device has no memory left for a canvas of this size.");
    return context;
}

/** Random numbers from 0 to 1 that are the same for the same seed (mulberry32). */
export function createRandom(seed: number) {
    let state = seed | 0;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

type Octave = [ cells: number, weight: number ];

/** A square that repeats without a seam, filled from noise: `toPixel` gives a gray and an opacity. */
function drawNoise(
    size: number, octaves: Octave[], seed: number, warp: number,
    toPixel: (value: number) => [ gray: number, opacity: number ]
) {
    const canvas = createCanvas(size, size);
    const ctx = getContext(canvas);
    const image = ctx.createImageData(size, size);
    const noise = warpNoise(createTileNoise(size, octaves, seed), size, warp);
    for (const [ i, value ] of noise.entries()) {
        const [ gray, opacity ] = toPixel(value);
        image.data.fill(gray, i * 4, i * 4 + 3);
        image.data[i * 4 + 3] = clamp(opacity, 0, 1) * 255;
    }
    ctx.putImageData(image, 0, 0);
    return canvas;
}

/** Noise from 0 to 1 that repeats every `n` pixels. */
function createTileNoise(n: number, octaves: Octave[], seed: number) {
    const out = new Float32Array(n * n);
    let total = 0;
    for (const [ cells, weight ] of octaves) {
        const lattice = Float32Array.from({ length: cells * cells }, createRandom(seed + cells));
        total += weight;
        for (let y = 0; y < n; y++) {
            const fy = (y / n) * cells;
            const y0 = Math.floor(fy);
            const ty = smoothstep(0, 1, fy - y0);
            const row = y0 * cells;
            const nextRow = ((y0 + 1) % cells) * cells;
            for (let x = 0; x < n; x++) {
                const fx = (x / n) * cells;
                const x0 = Math.floor(fx);
                const x1 = (x0 + 1) % cells;
                const tx = smoothstep(0, 1, fx - x0);
                const top = lattice[row + x0] * (1 - tx) + lattice[row + x1] * tx;
                const bottom = lattice[nextRow + x0] * (1 - tx) + lattice[nextRow + x1] * tx;
                out[y * n + x] += weight * (top * (1 - ty) + bottom * ty);
            }
        }
    }
    return out.map((value) => value / total);
}

/** Bends noise by itself, which hides the square grid that large blotches otherwise show. */
function warpNoise(noise: Float32Array, n: number, reach: number) {
    const wrap = (v: number) => ((Math.round(v) % n) + n) % n;
    const at = (x: number, y: number) => noise[wrap(y) * n + wrap(x)];
    return noise.map((_, i) => {
        const x = i % n;
        const y = (i - x) / n;
        const a = at(x + n / 5, y + n / 3);
        const b = at(x + n / 2, y - n / 4);
        return at(x + (a - 0.5) * reach, y + (b - 0.5) * reach);
    });
}

type DrawStamp = (ctx: CanvasRenderingContext2D, radius: number, random: () => number) => void;

function drawStamp(size: number, seed: number, draw: DrawStamp) {
    const canvas = createCanvas(size, size);
    const ctx = getContext(canvas);
    ctx.translate(size / 2, size / 2);
    draw(ctx, size / 2, createRandom(seed));
    return canvas;
}

function drawPencilStamp(ctx: CanvasRenderingContext2D, r: number, random: () => number) {
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
    gradient.addColorStop(0, "#000");
    gradient.addColorStop(0.55, "#000c");
    gradient.addColorStop(1, "#0000");
    ctx.fillStyle = gradient;
    ctx.fillRect(-r, -r, 2 * r, 2 * r);
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#0009";
    for (let i = 0; i < 90; i++) {
        fillDot(ctx, (random() - 0.5) * 2 * r, (random() - 0.5) * 2 * r, 1 + random() * 2);
    }
}

function drawWatercolorStamp(ctx: CanvasRenderingContext2D, r: number, random: () => number) {
    const waves = [ 2, 3, 5, 9 ].map((count) => ({ count, phase: random() * 7 }));
    ctx.beginPath();
    for (let angle = 0; angle < 6.28; angle += 0.05) {
        let reach = 0.93;
        for (const { count, phase } of waves) {
            reach += (0.045 / Math.sqrt(count)) * Math.sin(count * angle + phase);
        }
        ctx.lineTo(Math.cos(angle) * r * reach, Math.sin(angle) * r * reach);
    }
    ctx.fill();
}

function drawBristles(
    ctx: CanvasRenderingContext2D, r: number, random: () => number, count: number, load: number
) {
    for (let i = 0; i < count; i++) {
        const angle = random() * 6.283;
        const distance = Math.sqrt(random()) * r * 0.93;
        ctx.globalAlpha = 0.35 + random() * 0.65;
        const radius = (1.2 + random() * 2.6) * (1 + load * 0.25);
        fillDot(ctx, Math.cos(angle) * distance * 0.55, Math.sin(angle) * distance, radius);
    }
}

function fillDot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
}
