/**
 * High-speed QR canvas transmitter powered by `uqr` + batched `Path2D`.
 *
 * - Crisp integer module scaling (`imageSmoothingEnabled = false`) on pure
 *   `#FFFFFF` quiet zone with pure `#000000` modules for maximum camera contrast.
 * - Single-frame static fast-path renders once with zero `requestAnimationFrame`
 *   churn.
 * - Multi-frame animated playback paces via `requestAnimationFrame` + bounded
 *   delta accumulator, with an LRU matrix cache so cycle 2+ performs zero QR
 *   re-encoding.
 */

import {
  DEFAULT_OPTICAL_DENSITY,
  OPTICAL_DENSITIES,
  generateQrMatrix,
  type QrEccLevel,
  type QrMatrix,
} from "../core/optical";
import type { OpticalDensityId } from "../core/protocol/types";
import type { OpticalTxFrameEvent } from "./types";

const MIN_FPS = 1;
const MAX_FPS = 30;
const DEFAULT_MAX_PIXEL_SIZE = 1080;
const MAX_CACHED_MATRICES = 512;

function clampFps(fps: number): number {
  if (!Number.isFinite(fps)) return OPTICAL_DENSITIES[DEFAULT_OPTICAL_DENSITY].targetFps;
  return Math.max(MIN_FPS, Math.min(MAX_FPS, Math.round(fps)));
}

/**
 * Paint a precomputed `QrMatrix` onto a canvas at exact integer pixel scale
 * using a single batched `Path2D` draw call.
 */
export function paintQrMatrixToCanvas(
  canvas: HTMLCanvasElement,
  matrix: QrMatrix,
  maxPixelSize = DEFAULT_MAX_PIXEL_SIZE,
): void {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) {
    throw new Error("无法获取二维码 2D 画布上下文");
  }

  const cssWidth = canvas.clientWidth || canvas.parentElement?.clientWidth || 440;
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1;
  const desiredPx = Math.max(matrix.size, Math.min(maxPixelSize, Math.round(cssWidth * dpr)));
  const modulePx = Math.max(1, Math.floor(desiredPx / matrix.size));
  const pixelSize = matrix.size * modulePx;

  if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
    canvas.width = pixelSize;
    canvas.height = pixelSize;
  }

  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, pixelSize, pixelSize);
  ctx.fillStyle = "#000000";

  const { size, modules } = matrix;
  if (typeof Path2D === "function") {
    const path = new Path2D();
    for (let y = 0; y < size; y++) {
      const rowOffset = y * size;
      const py = y * modulePx;
      for (let x = 0; x < size; x++) {
        if (modules[rowOffset + x] === 1) {
          path.rect(x * modulePx, py, modulePx, modulePx);
        }
      }
    }
    ctx.fill(path);
    return;
  }

  for (let y = 0; y < size; y++) {
    const rowOffset = y * size;
    const py = y * modulePx;
    for (let x = 0; x < size; x++) {
      if (modules[rowOffset + x] === 1) {
        ctx.fillRect(x * modulePx, py, modulePx, modulePx);
      }
    }
  }
}

export interface RenderStaticQrOptions {
  readonly ecc?: QrEccLevel;
  readonly border?: number;
  readonly maxPixelSize?: number;
}

/** Convenience helper to render a single crisp static QR code onto a canvas. */
export function renderStaticQr(
  canvas: HTMLCanvasElement,
  text: string,
  options: RenderStaticQrOptions = {},
): QrMatrix {
  const matrix = generateQrMatrix(text, {
    ecc: options.ecc ?? "L",
    border: options.border ?? 4,
  });
  paintQrMatrixToCanvas(canvas, matrix, options.maxPixelSize);
  return matrix;
}

export interface OpticalTransmitterStartOptions {
  readonly fps?: number;
  readonly density?: OpticalDensityId;
  readonly ecc?: QrEccLevel;
  readonly border?: number;
  readonly maxPixelSize?: number;
  readonly onFrame?: (event: OpticalTxFrameEvent) => void;
  readonly onError?: (error: Error) => void;
}

export interface OpticalTransmitterUpdateOptions {
  readonly fps?: number;
  readonly density?: OpticalDensityId;
  readonly ecc?: QrEccLevel;
  readonly border?: number;
}

export class OpticalTransmitter {
  private readonly canvas: HTMLCanvasElement;
  private readonly matrixCache = new Map<string, QrMatrix>();

  private frames: readonly string[] = [];
  private density: OpticalDensityId = DEFAULT_OPTICAL_DENSITY;
  private ecc: QrEccLevel = "L";
  private border = 4;
  private maxPixelSize = DEFAULT_MAX_PIXEL_SIZE;
  private fps: number = OPTICAL_DENSITIES[DEFAULT_OPTICAL_DENSITY].targetFps;

  private onFrame?: (event: OpticalTxFrameEvent) => void;
  private onError?: (error: Error) => void;

  private frameIndex = 0;
  private cycle = 0;
  private isRunning = false;
  private isPaused = false;
  private rafId: number | null = null;
  private lastTickMs = 0;
  private accumulatorMs = 0;
  private recentFrameTimes: number[] = [];

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  get running(): boolean {
    return this.isRunning;
  }

  get paused(): boolean {
    return this.isPaused;
  }

  get currentFps(): number {
    return this.fps;
  }

  get currentDensity(): OpticalDensityId {
    return this.density;
  }

  start(frames: readonly string[], options: OpticalTransmitterStartOptions = {}): void {
    if (frames.length === 0) {
      throw new RangeError("OpticalTransmitter requires at least one frame");
    }
    this.stop();

    const density = options.density ?? DEFAULT_OPTICAL_DENSITY;
    const preset = OPTICAL_DENSITIES[density];
    this.frames = frames;
    this.density = density;
    this.ecc = options.ecc ?? preset.ecc;
    this.border = options.border ?? preset.border;
    this.maxPixelSize = options.maxPixelSize ?? DEFAULT_MAX_PIXEL_SIZE;
    this.fps = clampFps(options.fps ?? preset.targetFps);
    this.onFrame = options.onFrame;
    this.onError = options.onError;

    this.frameIndex = 0;
    this.cycle = 0;
    this.isRunning = true;
    this.isPaused = false;
    this.accumulatorMs = 0;
    this.recentFrameTimes = [];

    if (!this.renderCurrentFrame()) return;

    // Single-frame static QR fast-path: draw once and do not run rAF.
    if (this.frames.length === 1) return;

    this.lastTickMs = performance.now();
    this.scheduleNextRaf();
  }

  /** Switch frame rate live without interrupting the current cycle. */
  setFps(nextFps: number): void {
    this.fps = clampFps(nextFps);
    this.accumulatorMs = 0;
  }

  /**
   * Swap the frame sequence (e.g. live density switch) while preserving active
   * playback callbacks.
   */
  updateFrames(
    frames: readonly string[],
    options: OpticalTransmitterUpdateOptions = {},
  ): void {
    if (frames.length === 0) {
      throw new RangeError("OpticalTransmitter requires at least one frame");
    }
    this.cancelRaf();
    this.matrixCache.clear();

    const density = options.density ?? this.density;
    const preset = OPTICAL_DENSITIES[density];
    this.frames = frames;
    this.density = density;
    this.ecc = options.ecc ?? preset.ecc;
    this.border = options.border ?? preset.border;
    if (options.fps !== undefined) {
      this.fps = clampFps(options.fps);
    } else if (options.density !== undefined) {
      this.fps = clampFps(preset.targetFps);
    }

    this.frameIndex = 0;
    this.cycle = 0;
    this.accumulatorMs = 0;
    this.recentFrameTimes = [];

    if (!this.isRunning) return;
    if (!this.renderCurrentFrame()) return;
    if (!this.isPaused && this.frames.length > 1) {
      this.lastTickMs = performance.now();
      this.scheduleNextRaf();
    }
  }

  pause(): void {
    if (!this.isRunning || this.isPaused) return;
    this.isPaused = true;
    this.cancelRaf();
  }

  resume(): void {
    if (!this.isRunning || !this.isPaused) return;
    this.isPaused = false;
    if (this.frames.length > 1) {
      this.lastTickMs = performance.now();
      this.accumulatorMs = 0;
      this.scheduleNextRaf();
    }
  }

  stop(): void {
    this.isRunning = false;
    this.isPaused = false;
    this.cancelRaf();
    this.matrixCache.clear();
    this.recentFrameTimes = [];
    this.frames = [];
  }

  private cancelRaf(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private scheduleNextRaf(): void {
    this.rafId = requestAnimationFrame(this.handleRaf);
  }

  private readonly handleRaf = (now: number): void => {
    this.rafId = null;
    if (!this.isRunning || this.isPaused || this.frames.length <= 1) return;

    const intervalMs = 1000 / this.fps;
    const deltaMs = Math.max(0, now - this.lastTickMs);
    this.lastTickMs = now;
    // Clamp accumulated lag so returning from a background tab does not burst frames.
    this.accumulatorMs = Math.min(this.accumulatorMs + deltaMs, intervalMs * 2);

    if (this.accumulatorMs >= intervalMs) {
      this.accumulatorMs -= intervalMs;
      this.frameIndex += 1;
      if (this.frameIndex >= this.frames.length) {
        this.frameIndex = 0;
        this.cycle += 1;
      }
      if (!this.renderCurrentFrame()) return;
    }

    if (this.isRunning && !this.isPaused) {
      this.scheduleNextRaf();
    }
  };

  private getOrEncodeMatrix(text: string): QrMatrix {
    const cacheKey = `${this.ecc}:${this.border}:${text}`;
    const cached = this.matrixCache.get(cacheKey);
    if (cached) return cached;

    const matrix = generateQrMatrix(text, { ecc: this.ecc, border: this.border });
    if (this.matrixCache.size >= MAX_CACHED_MATRICES) {
      const oldest = this.matrixCache.keys().next().value;
      if (oldest !== undefined) this.matrixCache.delete(oldest);
    }
    this.matrixCache.set(cacheKey, matrix);
    return matrix;
  }

  private computeActualFps(now: number): number {
    this.recentFrameTimes.push(now);
    const cutoff = now - 1000;
    while (this.recentFrameTimes.length > 0 && this.recentFrameTimes[0]! < cutoff) {
      this.recentFrameTimes.shift();
    }
    if (this.recentFrameTimes.length < 2) return this.fps;
    const spanMs = this.recentFrameTimes[this.recentFrameTimes.length - 1]! - this.recentFrameTimes[0]!;
    if (spanMs <= 0) return this.fps;
    return Number((((this.recentFrameTimes.length - 1) * 1000) / spanMs).toFixed(1));
  }

  private renderCurrentFrame(): boolean {
    const text = this.frames[this.frameIndex];
    if (!text) return false;
    try {
      const matrix = this.getOrEncodeMatrix(text);
      paintQrMatrixToCanvas(this.canvas, matrix, this.maxPixelSize);
      const staticMode = this.frames.length === 1;
      const now = performance.now();
      this.onFrame?.({
        frameIndex: this.frameIndex,
        frameCount: this.frames.length,
        cycle: this.cycle,
        fps: staticMode ? 0 : this.fps,
        actualFps: staticMode ? 0 : this.computeActualFps(now),
        staticMode,
        density: this.density,
        qrVersion: matrix.version,
      });
      return true;
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.stop();
      this.onError?.(err);
      return false;
    }
  }
}
