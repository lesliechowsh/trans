/**
 * Pure native hardware-accelerated image compression (zero external deps).
 *
 * Uses `createImageBitmap` + `OffscreenCanvas.convertToBlob` in Workers/browsers,
 * with seamless fallback to `<canvas>.toBlob()` + `<img>` decoding when
 * `OffscreenCanvas` 2D is unavailable.
 *
 * Kept free of Worker instantiation so `pipeline.worker.ts` can import it directly
 * without circular bundling.
 */

/** Maximum raw source image size accepted before adaptive compression (25 MB). */
export const MAX_IMAGE_SOURCE_BYTES = 25 * 1024 * 1024;

/** Target byte budget for fast optical transfer (~6–10 s at balanced/turbo QR). */
export const FAST_IMAGE_TARGET_BYTES = 80 * 1024;

/** Default initial maximum edge length (pixels) for fast high-definition output. */
export const DEFAULT_IMAGE_MAX_EDGE = 1440;

export interface CompressImageOptions {
  /** Target output size ceiling in bytes (default: 80 KB). */
  readonly targetBytes?: number;
  /** Initial maximum width/height in pixels (default: 1440). */
  readonly maxEdge?: number;
}

export interface CompressImageResult {
  readonly data: Uint8Array;
  readonly name: string;
  readonly mime: string;
  readonly originalSize: number;
  readonly size: number;
  readonly compressed: boolean;
}

interface DrawableSource {
  readonly width: number;
  readonly height: number;
  readonly drawable: CanvasImageSource;
  readonly cleanup: () => void;
}

interface CanvasSurface {
  readonly width: number;
  readonly height: number;
  resize(width: number, height: number): void;
  draw(source: CanvasImageSource, width: number, height: number, fillWhite: boolean): void;
  toBlob(mime: string, quality: number): Promise<Blob | null>;
}

/**
 * Compute aspect-ratio-preserving dimensions capped at `maxEdge` without upscaling.
 */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const limit = Math.max(1, Math.round(maxEdge));
  const longest = Math.max(safeW, safeH);
  if (longest <= limit) {
    return { width: safeW, height: safeH };
  }
  const scale = limit / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Rewrite an image filename extension to match the transcoded output MIME.
 */
export function rewriteImageExtension(name: string, mime: string): string {
  const ext =
    mime === "image/webp"
      ? "webp"
      : mime === "image/jpeg" || mime === "image/jpg"
        ? "jpg"
        : mime === "image/png"
          ? "png"
          : null;
  if (!ext) return name;

  const trimmed = name.trim();
  if (!trimmed) return `image.${ext}`;
  const dotIdx = trimmed.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) {
    return `${trimmed}.${ext}`;
  }
  return `${trimmed.slice(0, dotIdx)}.${ext}`;
}

/** Check whether `OffscreenCanvas` with 2D context + `convertToBlob` is usable here. */
export function canUseOffscreenImageCompress(): boolean {
  if (typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function") {
    return false;
  }
  try {
    const probe = new OffscreenCanvas(1, 1);
    const ctx = probe.getContext("2d");
    return Boolean(ctx && typeof probe.convertToBlob === "function");
  } catch {
    return false;
  }
}

function createOffscreenSurface(): CanvasSurface | null {
  if (typeof OffscreenCanvas !== "function") return null;
  try {
    const canvas = new OffscreenCanvas(1, 1);
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof canvas.convertToBlob !== "function") return null;
    return {
      get width() {
        return canvas.width;
      },
      get height() {
        return canvas.height;
      },
      resize(width: number, height: number) {
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
      },
      draw(source: CanvasImageSource, width: number, height: number, fillWhite: boolean) {
        ctx.clearRect(0, 0, width, height);
        if (fillWhite) {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, width, height);
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(source, 0, 0, width, height);
      },
      async toBlob(mime: string, quality: number): Promise<Blob | null> {
        try {
          return await canvas.convertToBlob({ type: mime, quality });
        } catch {
          return null;
        }
      },
    };
  } catch {
    return null;
  }
}

function createHtmlCanvasSurface(): CanvasSurface | null {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof canvas.toBlob !== "function") return null;
    return {
      get width() {
        return canvas.width;
      },
      get height() {
        return canvas.height;
      },
      resize(width: number, height: number) {
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
      },
      draw(source: CanvasImageSource, width: number, height: number, fillWhite: boolean) {
        ctx.clearRect(0, 0, width, height);
        if (fillWhite) {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, width, height);
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(source, 0, 0, width, height);
      },
      toBlob(mime: string, quality: number): Promise<Blob | null> {
        return new Promise((resolve) => {
          try {
            canvas.toBlob((blob) => resolve(blob), mime, quality);
          } catch {
            resolve(null);
          }
        });
      },
    };
  } catch {
    return null;
  }
}

async function decodeDrawable(source: Blob): Promise<DrawableSource | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(source);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          width: bitmap.width,
          height: bitmap.height,
          drawable: bitmap,
          cleanup: () => {
            try {
              bitmap.close();
            } catch {
              /* ignore */
            }
          },
        };
      }
      bitmap.close();
    } catch {
      /* Fall through to HTMLImageElement decode if available. */
    }
  }

  if (
    typeof Image === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const objectUrl = URL.createObjectURL(source);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Image decode failed"));
        el.src = objectUrl;
      });
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width > 0 && height > 0) {
        return {
          width,
          height,
          drawable: img,
          cleanup: () => URL.revokeObjectURL(objectUrl),
        };
      }
      URL.revokeObjectURL(objectUrl);
    } catch {
      URL.revokeObjectURL(objectUrl);
    }
  }

  return null;
}

async function detectOutputMime(surface: CanvasSurface): Promise<"image/webp" | "image/jpeg"> {
  surface.resize(1, 1);
  const probe = await surface.toBlob("image/webp", 0.8);
  if (probe && probe.size > 0 && probe.type === "image/webp") {
    return "image/webp";
  }
  return "image/jpeg";
}

function resolveFileName(source: File | Blob, explicitName?: string): string {
  if (explicitName && explicitName.trim().length > 0) return explicitName;
  if ("name" in source && typeof source.name === "string" && source.name.trim().length > 0) {
    return source.name;
  }
  return "image";
}

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Uint8Array(await new Response(blob).arrayBuffer());
}

/**
 * Direct native image compression running in the current thread (Worker or Main).
 *
 * Adapts resolution and quality downward (`1440 → 1080`, `q: 0.78 → 0.62 → 0.48`),
 * stopping as soon as output `<= targetBytes`, and strictly refuses to return a
 * compressed result larger than the original input.
 */
export async function compressImageDirect(
  source: File | Blob,
  name?: string,
  options: CompressImageOptions = {},
): Promise<CompressImageResult> {
  const baseName = resolveFileName(source, name);
  const originalMime = source.type || "application/octet-stream";
  const original = await blobToUint8Array(source);
  const originalSize = original.byteLength;

  if (originalSize === 0 || originalSize > MAX_IMAGE_SOURCE_BYTES) {
    return {
      data: original,
      name: baseName,
      mime: originalMime,
      originalSize,
      size: originalSize,
      compressed: false,
    };
  }

  const targetBytes = Math.max(
    4_096,
    Math.round(options.targetBytes ?? FAST_IMAGE_TARGET_BYTES),
  );
  const initialMaxEdge = Math.max(
    128,
    Math.round(options.maxEdge ?? DEFAULT_IMAGE_MAX_EDGE),
  );
  const secondaryMaxEdge = Math.min(initialMaxEdge, 1080);

  const surface = createOffscreenSurface() ?? createHtmlCanvasSurface();
  if (!surface) {
    return {
      data: original,
      name: baseName,
      mime: originalMime,
      originalSize,
      size: originalSize,
      compressed: false,
    };
  }

  const decoded = await decodeDrawable(source);
  if (!decoded) {
    return {
      data: original,
      name: baseName,
      mime: originalMime,
      originalSize,
      size: originalSize,
      compressed: false,
    };
  }

  try {
    const outputMime = await detectOutputMime(surface);
    const fillWhite = outputMime === "image/jpeg";

    const steps: Array<{ maxEdge: number; quality: number }> = [
      { maxEdge: initialMaxEdge, quality: 0.78 },
      { maxEdge: initialMaxEdge, quality: 0.62 },
    ];
    if (secondaryMaxEdge < initialMaxEdge) {
      steps.push({ maxEdge: secondaryMaxEdge, quality: 0.62 });
    }
    steps.push({ maxEdge: secondaryMaxEdge, quality: 0.48 });

    let bestBlob: Blob | null = null;
    let drawnW = 0;
    let drawnH = 0;

    for (const step of steps) {
      const dims = computeScaledDimensions(decoded.width, decoded.height, step.maxEdge);
      if (dims.width !== drawnW || dims.height !== drawnH) {
        surface.resize(dims.width, dims.height);
        surface.draw(decoded.drawable, dims.width, dims.height, fillWhite);
        drawnW = dims.width;
        drawnH = dims.height;
      }

      const candidate = await surface.toBlob(outputMime, step.quality);
      if (!candidate || candidate.size <= 0) continue;

      if (!bestBlob || candidate.size < bestBlob.size) {
        bestBlob = candidate;
      }

      if (candidate.size <= targetBytes) {
        break;
      }
    }

    if (bestBlob && bestBlob.size > 0 && bestBlob.size < originalSize) {
      const data = await blobToUint8Array(bestBlob);
      if (data.byteLength > 0 && data.byteLength < originalSize) {
        const finalMime = bestBlob.type || outputMime;
        return {
          data,
          name: rewriteImageExtension(baseName, finalMime),
          mime: finalMime,
          originalSize,
          size: data.byteLength,
          compressed: true,
        };
      }
    }
  } catch {
    /* Best-effort compression; fall back to original bytes cleanly. */
  } finally {
    decoded.cleanup();
  }

  return {
    data: original,
    name: baseName,
    mime: originalMime,
    originalSize,
    size: originalSize,
    compressed: false,
  };
}
