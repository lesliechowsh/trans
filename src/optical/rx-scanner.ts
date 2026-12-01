/**
 * Zero-jank optical QR scanner backed by `requestVideoFrameCallback`,
 * optional native `BarcodeDetector` fast-path, and `optical-rx.worker.ts`
 * (`zxing-wasm/reader`).
 *
 * Guarantees:
 * - Never blocks the main UI thread (WASM decode runs in Web Worker with
 *   zero-copy `ArrayBuffer` transfer).
 * - Strict backpressure: at most 1 in-flight decode at any time.
 * - Periodic `tryHarder: true` escalation on consecutive misses.
 * - Emits corner quads in `<video>` intrinsic pixel space across both engines.
 */

import type {
  OpticalRxEngine,
  OpticalRxWorkerRequest,
  OpticalRxWorkerResponse,
  OpticalScanEvent,
  OpticalScanTelemetry,
  QuadPosition,
} from "./types";

interface NativeBarcodeCornerPoint {
  readonly x: number;
  readonly y: number;
}

interface NativeDetectedBarcode {
  readonly rawValue: string;
  readonly cornerPoints?: readonly NativeBarcodeCornerPoint[];
}

interface NativeBarcodeDetector {
  detect(source: HTMLVideoElement | HTMLCanvasElement): Promise<readonly NativeDetectedBarcode[]>;
}

interface NativeBarcodeDetectorConstructor {
  new (options?: { formats?: readonly string[] }): NativeBarcodeDetector;
  getSupportedFormats?: () => Promise<readonly string[]>;
}

/** Consecutive miss frames before native BarcodeDetector auto-falls back to zxing-wasm. */
const NATIVE_MISS_FALLBACK_FRAMES = 20;

export interface OpticalScannerOptions {
  /** Prefer hardware-accelerated native `BarcodeDetector` when available (default `true`). */
  readonly preferNative?: boolean;
  /** Maximum width/height when downscaling frames for worker decoding (default `960`). */
  readonly maxScanDimension?: number;
  /** Run `tryHarder: true` every N consecutive miss frames in WASM worker (default `4`). */
  readonly tryHarderEvery?: number;
  readonly onDecode?: (event: OpticalScanEvent) => void;
  readonly onTelemetry?: (telemetry: OpticalScanTelemetry) => void;
  readonly onError?: (error: Error) => void;
}

/**
 * Feature-detect native `BarcodeDetector` with verified `"qr_code"` support.
 * Returns `null` on iOS Safari / WebKit and Firefox (where it is disabled).
 */
export async function detectNativeQrDetector(): Promise<NativeBarcodeDetector | null> {
  const globalObj = globalThis as unknown as {
    BarcodeDetector?: NativeBarcodeDetectorConstructor;
  };
  const Ctor = globalObj.BarcodeDetector;
  if (typeof Ctor !== "function") return null;
  try {
    if (typeof Ctor.getSupportedFormats === "function") {
      const formats = await Ctor.getSupportedFormats();
      if (!formats.includes("qr_code")) return null;
    }
    return new Ctor({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

function cornerPointsToQuad(
  points: readonly NativeBarcodeCornerPoint[] | undefined,
): QuadPosition | null {
  if (!points || points.length < 4) return null;
  return {
    topLeft: { x: points[0]!.x, y: points[0]!.y },
    topRight: { x: points[1]!.x, y: points[1]!.y },
    bottomRight: { x: points[2]!.x, y: points[2]!.y },
    bottomLeft: { x: points[3]!.x, y: points[3]!.y },
  };
}

function scaleQuad(
  position: QuadPosition | null,
  scaleX: number,
  scaleY: number,
): QuadPosition | null {
  if (!position) return null;
  return {
    topLeft: { x: position.topLeft.x * scaleX, y: position.topLeft.y * scaleY },
    topRight: { x: position.topRight.x * scaleX, y: position.topRight.y * scaleY },
    bottomLeft: { x: position.bottomLeft.x * scaleX, y: position.bottomLeft.y * scaleY },
    bottomRight: { x: position.bottomRight.x * scaleX, y: position.bottomRight.y * scaleY },
  };
}

export class OpticalScanner {
  private readonly video: HTMLVideoElement;
  private readonly preferNative: boolean;
  private readonly maxScanDimension: number;
  private readonly tryHarderEvery: number;
  private readonly onDecode?: (event: OpticalScanEvent) => void;
  private readonly onTelemetry?: (telemetry: OpticalScanTelemetry) => void;
  private readonly onError?: (error: Error) => void;

  private nativeDetector: NativeBarcodeDetector | null = null;
  private worker: Worker | null = null;
  private activeEngine: OpticalRxEngine = "zxing-wasm";

  private captureCanvas: HTMLCanvasElement | null = null;
  private captureCtx: CanvasRenderingContext2D | null = null;

  private running = false;
  private inFlight = false;
  private nextRequestId = 1;
  private pendingScaleX = 1;
  private pendingScaleY = 1;
  private missCount = 0;

  private framesProcessed = 0;
  private framesDecoded = 0;
  private recentFrameTimes: number[] = [];

  private vfcHandle: number | null = null;
  private rafHandle: number | null = null;

  constructor(video: HTMLVideoElement, options: OpticalScannerOptions = {}) {
    this.video = video;
    this.preferNative = options.preferNative ?? true;
    this.maxScanDimension = Math.max(320, options.maxScanDimension ?? 960);
    this.tryHarderEvery = Math.max(1, options.tryHarderEvery ?? 4);
    this.onDecode = options.onDecode;
    this.onTelemetry = options.onTelemetry;
    this.onError = options.onError;
  }

  get engine(): OpticalRxEngine {
    return this.activeEngine;
  }

  get active(): boolean {
    return this.running;
  }

  async start(): Promise<OpticalRxEngine> {
    if (this.running) return this.activeEngine;
    this.running = true;
    this.inFlight = false;
    this.missCount = 0;
    this.framesProcessed = 0;
    this.framesDecoded = 0;
    this.recentFrameTimes = [];

    if (this.preferNative) {
      const native = await detectNativeQrDetector();
      if (!this.running) return this.activeEngine;
      if (native) {
        this.nativeDetector = native;
        this.activeEngine = "native";
        this.scheduleNextFrame();
        return this.activeEngine;
      }
    }

    this.initWorkerEngine();
    this.scheduleNextFrame();
    return this.activeEngine;
  }

  stop(): void {
    if (!this.running && !this.worker) return;
    this.running = false;
    this.inFlight = false;
    this.cancelScheduledFrame();

    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }

    this.nativeDetector = null;
    this.captureCanvas = null;
    this.captureCtx = null;
    this.recentFrameTimes = [];
  }

  private initWorkerEngine(): void {
    this.nativeDetector = null;
    this.activeEngine = "zxing-wasm";

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      throw new Error("无法创建光码扫描画布上下文");
    }
    this.captureCanvas = canvas;
    this.captureCtx = ctx;

    const worker = new Worker(
      new URL("../workers/optical-rx.worker.ts", import.meta.url),
      { type: "module" },
    );

    worker.onmessage = (event: MessageEvent<OpticalRxWorkerResponse>) => {
      this.handleWorkerMessage(event.data);
    };

    worker.onerror = (event: ErrorEvent) => {
      this.inFlight = false;
      this.onError?.(new Error(event.message || "光码解码线程发生异常"));
    };

    this.worker = worker;
    const warmup: OpticalRxWorkerRequest = { type: "warmup" };
    worker.postMessage(warmup);
  }

  private handleWorkerMessage(message: OpticalRxWorkerResponse): void {
    if (!this.running || !message) return;

    if (message.type === "ready") return;

    if (message.type === "error") {
      this.inFlight = false;
      this.onError?.(new Error(message.message));
      return;
    }

    this.inFlight = false;
    const scaledPos = scaleQuad(message.position, this.pendingScaleX, this.pendingScaleY);
    this.recordResult(message.text, scaledPos, message.decodeMs, "zxing-wasm");
  }

  private scheduleNextFrame(): void {
    if (!this.running) return;
    if (typeof this.video.requestVideoFrameCallback === "function") {
      this.vfcHandle = this.video.requestVideoFrameCallback(this.handleVideoFrame);
    } else {
      this.rafHandle = requestAnimationFrame(this.handleVideoFrame);
    }
  }

  private cancelScheduledFrame(): void {
    if (this.vfcHandle !== null && typeof this.video.cancelVideoFrameCallback === "function") {
      this.video.cancelVideoFrameCallback(this.vfcHandle);
    }
    this.vfcHandle = null;
    if (this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
    }
    this.rafHandle = null;
  }

  private readonly handleVideoFrame = (): void => {
    this.vfcHandle = null;
    this.rafHandle = null;
    if (!this.running) return;

    if (!this.inFlight && this.video.readyState >= 2 && this.video.videoWidth > 0 && this.video.videoHeight > 0) {
      if (this.nativeDetector) {
        this.scanWithNative(this.nativeDetector);
      } else if (this.worker && this.captureCanvas && this.captureCtx) {
        this.scanWithWorker(this.worker, this.captureCanvas, this.captureCtx);
      }
    }

    if (this.running) {
      this.scheduleNextFrame();
    }
  };

  private fallbackToWorker(): void {
    this.missCount = 0;
    try {
      this.initWorkerEngine();
    } catch (fallbackErr: unknown) {
      this.onError?.(
        fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)),
      );
    }
  }

  private scanWithNative(detector: NativeBarcodeDetector): void {
    this.inFlight = true;
    const startedAt = performance.now();

    void detector
      .detect(this.video)
      .then((barcodes) => {
        if (!this.running) return;
        this.inFlight = false;
        const decodeMs = performance.now() - startedAt;
        const hit = barcodes.find((item) => item.rawValue.length > 0);
        const position = hit ? cornerPointsToQuad(hit.cornerPoints) : null;
        this.recordResult(hit ? hit.rawValue : null, position, decodeMs, "native");
        if (
          !hit &&
          this.activeEngine === "native" &&
          this.missCount >= NATIVE_MISS_FALLBACK_FRAMES
        ) {
          this.fallbackToWorker();
        }
      })
      .catch(() => {
        if (!this.running) return;
        this.inFlight = false;
        // Seamless runtime fallback to zxing-wasm worker if native BarcodeDetector fails.
        this.fallbackToWorker();
      });
  }

  private scanWithWorker(
    worker: Worker,
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
  ): void {
    try {
      const videoW = this.video.videoWidth;
      const videoH = this.video.videoHeight;
      const scale = Math.min(1, this.maxScanDimension / Math.max(videoW, videoH));
      const width = Math.max(1, Math.round(videoW * scale));
      const height = Math.max(1, Math.round(videoH * scale));

      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;

      ctx.drawImage(this.video, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      const buffer = imageData.data.buffer;

      this.inFlight = true;
      this.pendingScaleX = videoW / width;
      this.pendingScaleY = videoH / height;

      const tryHarder = this.missCount > 0 && this.missCount % this.tryHarderEvery === 0;
      const request: OpticalRxWorkerRequest = {
        type: "decode",
        id: this.nextRequestId++,
        buffer,
        width,
        height,
        tryHarder,
      };
      worker.postMessage(request, [buffer]);
    } catch (error: unknown) {
      this.stop();
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private recordResult(
    text: string | null,
    position: QuadPosition | null,
    decodeMs: number,
    engine: OpticalRxEngine,
  ): void {
    const now = performance.now();
    this.framesProcessed += 1;
    this.recentFrameTimes.push(now);
    const cutoff = now - 1000;
    while (this.recentFrameTimes.length > 0 && this.recentFrameTimes[0]! < cutoff) {
      this.recentFrameTimes.shift();
    }

    const fps = this.recentFrameTimes.length;
    if (text !== null && text.length > 0) {
      this.framesDecoded += 1;
      this.missCount = 0;
      this.onDecode?.({
        text,
        position,
        decodeMs,
        fps,
        engine,
      });
    } else {
      this.missCount += 1;
    }

    this.onTelemetry?.({
      framesProcessed: this.framesProcessed,
      framesDecoded: this.framesDecoded,
      decodeMs,
      fps,
      engine,
      position,
    });
  }
}
