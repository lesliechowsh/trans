import { Inflate, deflateSync } from "fflate";

/** Hard ceiling on inflated output (16 MiB) to stop deflate bombs before OOM. */
export const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;

/** Only keep compressed output when it actually shrinks the payload by >5%. */
const COMPRESSION_GAIN_RATIO = 0.95;

/** Feed deflate input in 4 KiB slices so even max-ratio bombs abort quickly. */
const INFLATE_SLICE_BYTES = 4096;

const INCOMPRESSIBLE_EXACT_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/heic",
  "image/heif",
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

export class DecompressionLimitError extends Error {
  readonly actualBytes: number;
  readonly maxBytes: number;

  constructor(actualBytes: number, maxBytes: number) {
    super(`Decompressed payload exceeds safety limit (${actualBytes} > ${maxBytes} bytes)`);
    this.name = "DecompressionLimitError";
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
  }
}

export interface SmartCompressOptions {
  mime?: string;
  forceNone?: boolean;
  level?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
}

export interface SmartCompressResult {
  data: Uint8Array;
  compression: "none" | "deflate";
}

/**
 * Returns true when `mime` represents an already-compressed format where raw
 * deflate would waste CPU and rarely shrink bytes.
 */
export function isIncompressibleMime(mime?: string): boolean {
  if (!mime) return false;
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.length === 0) return false;
  if (INCOMPRESSIBLE_EXACT_MIMES.has(base)) return true;
  return base.startsWith("video/") || base.startsWith("audio/");
}

/**
 * Compress `data` with raw deflate (`fflate`) unless the MIME type is known to
 * be incompressible or compression fails to save at least 5%.
 */
export function smartCompress(
  data: Uint8Array,
  opts: SmartCompressOptions = {},
): SmartCompressResult {
  if (data.length === 0 || opts.forceNone || isIncompressibleMime(opts.mime)) {
    return { data, compression: "none" };
  }
  const compressed = deflateSync(data, { level: opts.level ?? 6 });
  if (compressed.length >= data.length * COMPRESSION_GAIN_RATIO) {
    return { data, compression: "none" };
  }
  return { data: compressed, compression: "deflate" };
}

/**
 * Inflate raw deflate bytes with a strict streaming output cap to defend
 * against decompression bombs without unbounded allocation.
 */
export function safeInflate(
  data: Uint8Array,
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
): Uint8Array {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer");
  }
  if (data.length === 0) {
    return new Uint8Array(0);
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let sawFinal = false;

  const inflater = new Inflate((chunk, final) => {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      throw new DecompressionLimitError(totalBytes, maxBytes);
    }
    if (chunk.length > 0) {
      chunks.push(chunk.slice());
    }
    if (final) {
      sawFinal = true;
    }
  });

  for (let offset = 0; offset < data.length; offset += INFLATE_SLICE_BYTES) {
    const end = Math.min(offset + INFLATE_SLICE_BYTES, data.length);
    inflater.push(data.subarray(offset, end), end === data.length);
  }

  if (!sawFinal) {
    throw new Error("Truncated or incomplete deflate stream");
  }

  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}
