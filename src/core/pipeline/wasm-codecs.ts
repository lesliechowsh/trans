/**
 * Self-hosted WASM lossless codecs for the SonicDrop v3 pipeline:
 *  - `brotli-wasm` (general lossless: Q6 for <= 1 KiB, Q9 for > 1 KiB, bounded
 *    streaming `DecompressStream` bomb guard)
 *  - `jpegxl/jpeg` (100% bit-exact lossless JPEG -> JXL -> JPEG transcoding,
 *    effort 3, verified end-to-end by trailing SHA-256)
 *
 * Pure TypeScript with zero DOM dependencies and zero CDN URLs. Safe in
 * browsers, Web Workers (`pipeline.worker.ts`), and Node/Vitest.
 */

import { DecompressionLimitError, MAX_DECOMPRESSED_BYTES } from "./compress";

/** Output slice size per streaming Brotli decompress iteration (4 KiB). */
const BROTLI_DECOMPRESS_SLICE_BYTES = 4096;

/** Payloads <= 1 KiB use Brotli Q6 (sub-millisecond); larger payloads use Q9. */
export const BROTLI_SHORT_THRESHOLD_BYTES = 1024;
export const BROTLI_SHORT_QUALITY = 6;
export const BROTLI_LARGE_QUALITY = 9;

/** Default effort for bit-exact lossless JPEG-to-JXL recompression (empirical E2E sweet spot). */
export const JXL_JPEG_EFFORT = 3;

/** Require at least 5% wire savings before adopting a lossless codec. */
export const LOSSLESS_GAIN_RATIO = 0.95;

export interface BrotliStreamResultLike {
  readonly buf: Uint8Array;
  readonly code: number;
  readonly input_offset: number;
  free(): void;
}

export interface BrotliDecompressStreamLike {
  decompress(input: Uint8Array, outputSize: number): BrotliStreamResultLike;
  free(): void;
}

export interface BrotliCodecModule {
  readonly BrotliStreamResultCode: {
    readonly ResultSuccess: number;
    readonly NeedsMoreInput: number;
    readonly NeedsMoreOutput: number;
  };
  compress(buf: Uint8Array, options?: { quality?: number }): Uint8Array;
  DecompressStream: new () => BrotliDecompressStreamLike;
}

export interface JxlJpegCodecModule {
  recompress(
    input: Uint8Array,
    options?: { effort?: number },
  ): Promise<{ bytes: Uint8Array }>;
  restore(input: Uint8Array): Promise<{ bytes: Uint8Array }>;
  supported?(): Promise<boolean>;
}

type BrotliLoader = () => Promise<BrotliCodecModule>;
type JxlJpegLoader = () => Promise<JxlJpegCodecModule>;

async function loadDefaultBrotli(): Promise<BrotliCodecModule> {
  if (typeof process !== "undefined" && Boolean(process.versions?.node)) {
    const moduleSpecifier = "node:module";
    const moduleMod = (await import(/* @vite-ignore */ moduleSpecifier)) as {
      createRequire: (url: string) => (id: string) => BrotliCodecModule;
    };
    return moduleMod.createRequire(import.meta.url)("brotli-wasm");
  }
  const webMod = await import("brotli-wasm");
  return (await webMod.default) as unknown as BrotliCodecModule;
}

async function loadDefaultJxlJpeg(): Promise<JxlJpegCodecModule> {
  return (await import("jpegxl/jpeg")) as unknown as JxlJpegCodecModule;
}

let brotliLoader: BrotliLoader = loadDefaultBrotli;
let jxlJpegLoader: JxlJpegLoader = loadDefaultJxlJpeg;
let brotliPromise: Promise<BrotliCodecModule> | null = null;
let jxlJpegPromise: Promise<JxlJpegCodecModule> | null = null;

/**
 * Override WASM codec loaders in unit tests (pass `undefined` to restore defaults).
 */
export function setWasmCodecLoadersForTests(overrides?: {
  brotli?: BrotliLoader;
  jxlJpeg?: JxlJpegLoader;
}): void {
  brotliLoader = overrides?.brotli ?? loadDefaultBrotli;
  jxlJpegLoader = overrides?.jxlJpeg ?? loadDefaultJxlJpeg;
  brotliPromise = null;
  jxlJpegPromise = null;
}

function getBrotliModule(): Promise<BrotliCodecModule> {
  if (!brotliPromise) {
    brotliPromise = brotliLoader().catch((error: unknown) => {
      brotliPromise = null;
      throw error;
    });
  }
  return brotliPromise;
}

function getJxlJpegModule(): Promise<JxlJpegCodecModule> {
  if (!jxlJpegPromise) {
    jxlJpegPromise = jxlJpegLoader().catch((error: unknown) => {
      jxlJpegPromise = null;
      throw error;
    });
  }
  return jxlJpegPromise;
}

/** Fast JPEG SOI magic check (`FF D8 FF`). */
export function isJpegMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** True when payload bytes look like a JPEG stream (magic match, optionally paired with JPEG MIME). */
export function isJpegPayload(bytes: Uint8Array, mime?: string): boolean {
  if (!isJpegMagic(bytes)) return false;
  if (!mime) return true;
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    base.length === 0 ||
    base === "image/jpeg" ||
    base === "image/jpg" ||
    base === "application/octet-stream"
  );
}

/**
 * Compress bytes with Brotli WASM (`quality: 6` for `<= 1024 B`, `quality: 9` for `> 1024 B`
 * unless explicitly overridden via `quality`).
 */
export async function compressBrotli(raw: Uint8Array, qualityOverride?: number): Promise<Uint8Array> {
  if (raw.length === 0) {
    return new Uint8Array(0);
  }
  const brotli = await getBrotliModule();
  const quality =
    qualityOverride ??
    (raw.length <= BROTLI_SHORT_THRESHOLD_BYTES ? BROTLI_SHORT_QUALITY : BROTLI_LARGE_QUALITY);
  return brotli.compress(raw, { quality });
}

/**
 * Decompress a Brotli stream in bounded 4 KiB slices, throwing
 * `DecompressionLimitError` immediately if output exceeds `maxBytes`.
 */
export async function safeDecompressBrotli(
  compressed: Uint8Array,
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer");
  }
  if (compressed.length === 0) {
    return new Uint8Array(0);
  }

  const brotli = await getBrotliModule();
  const { ResultSuccess, NeedsMoreInput } = brotli.BrotliStreamResultCode;
  const stream = new brotli.DecompressStream();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let offset = 0;

  try {
    for (;;) {
      const slice = compressed.subarray(offset);
      const res = stream.decompress(slice, BROTLI_DECOMPRESS_SLICE_BYTES);
      const outChunk = res.buf;
      const code = res.code;
      const consumed = res.input_offset;
      res.free();

      if (outChunk.length > 0) {
        totalBytes += outChunk.length;
        if (totalBytes > maxBytes) {
          throw new DecompressionLimitError(totalBytes, maxBytes);
        }
        chunks.push(outChunk);
      }

      offset += consumed;

      if (code === ResultSuccess) {
        break;
      }
      if (code === NeedsMoreInput && (offset >= compressed.length || (consumed === 0 && outChunk.length === 0))) {
        throw new Error("Truncated or incomplete brotli stream");
      }
    }
  } finally {
    stream.free();
  }

  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

export interface CompressJxlJpegOptions {
  readonly effort?: number;
  readonly minGainRatio?: number;
}

/**
 * Losslessly recompress a JPEG byte stream into a bit-exact-restorable JXL
 * container (default `effort: 3`). Returns `null` cleanly if SIMD/WASM is
 * unavailable, input is not a valid JPEG, or savings are below `minGainRatio`.
 */
export async function compressJxlJpeg(
  raw: Uint8Array,
  options: CompressJxlJpegOptions = {},
): Promise<Uint8Array | null> {
  if (!isJpegMagic(raw)) {
    return null;
  }
  const effort = options.effort ?? JXL_JPEG_EFFORT;
  const minGainRatio = options.minGainRatio ?? LOSSLESS_GAIN_RATIO;
  try {
    const jxl = await getJxlJpegModule();
    if (typeof jxl.supported === "function" && !(await jxl.supported())) {
      return null;
    }
    const { bytes } = await jxl.recompress(raw, { effort });
    if (bytes.byteLength === 0 || bytes.byteLength >= raw.byteLength * minGainRatio) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Reconstruct the 100% bit-exact original JPEG bytes from a `jxl-jpeg` stream,
 * enforcing the `maxBytes` decompression safety cap.
 */
export async function decompressJxlJpeg(
  jxlBytes: Uint8Array,
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer");
  }
  if (jxlBytes.length === 0) {
    throw new Error("Empty JXL-JPEG stream");
  }

  const jxl = await getJxlJpegModule();
  const { bytes } = await jxl.restore(jxlBytes);
  if (bytes.byteLength > maxBytes) {
    throw new DecompressionLimitError(bytes.byteLength, maxBytes);
  }
  return bytes;
}
