/**
 * SonicDrop v3 payload pipeline:
 *   raw input → optional zip bundle → smart deflate → optional AES-256-GCM → compact SD3 binary envelope
 *
 * Pure TypeScript: zero DOM APIs, zero Node Buffer. Safe in browsers, Web Workers, and Node/Vitest.
 */

import {
  defaultDecisionEngine,
  type CompressionPlan,
  type DecisionEngine,
} from "../decision";
import {
  bytesToHex,
  constantTimeEqual,
  sha256Bytes,
  utf8Decode,
  utf8Encode,
} from "../protocol/codec";
import type {
  CompressionCodec,
  DecodedPayload,
  PayloadMetadata,
  TextSubkind,
  TransportAdvice,
} from "../protocol/types";
import { adviseTransport } from "./advisor";
import {
  bundleFiles,
  safeFileName,
  unbundleFiles,
  type BundleFileInput,
} from "./bundle";
import {
  MAX_DECOMPRESSED_BYTES,
  safeInflate,
  smartCompress,
} from "./compress";
import { decryptBytes, encryptBytes, PassphraseRequiredError } from "./crypto";
import {
  decodeEnvelope,
  encodeEnvelope,
  EnvelopeIntegrityError,
} from "./envelope";
import {
  compressBrotli,
  compressJxlJpeg,
  decompressJxlJpeg,
  safeDecompressBrotli,
} from "./wasm-codecs";

export type PackInput =
  | { kind: "text"; text: string; name?: string; mime?: string; createdAt?: number }
  | { kind: "image"; data: Uint8Array; name?: string; mime?: string; createdAt?: number }
  | { kind: "file"; data: Uint8Array; name: string; mime?: string; createdAt?: number }
  | { kind: "bundle"; files: readonly BundleFileInput[]; name?: string; createdAt?: number };

export interface PackOptions {
  /** Optional E2E encryption passphrase (PBKDF2-SHA256 + AES-256-GCM). */
  passphrase?: string;
  /** Enable smart lossless compression (default: true). */
  compress?: boolean;
  /** Optional custom decision engine overriding compression/format rules. */
  decisionEngine?: DecisionEngine;
}

export interface PackedPayload {
  /** Complete v3 binary envelope bytes ready for acoustic or optical transport. */
  bytes: Uint8Array;
  metadata: PayloadMetadata;
  /** Lowercase hex SHA-256 of the unencrypted raw payload. */
  sha256: string;
  advice: TransportAdvice;
}

export interface UnpackOptions {
  /** Required when the envelope has the encrypted flag set. */
  passphrase?: string;
  /** Safety cap on inflated payload or total extracted bundle bytes (default: 16 MiB). */
  maxDecompressedBytes?: number;
  /** Safety cap on extracted file count for bundles (default: 1000). */
  maxBundleFiles?: number;
}

const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#][^\s]*$/i;
const OTP_NUMERIC_RE = /^\d{4,8}$/;
const OTP_SPLIT_RE = /^\d{3}[-\s]\d{3}$/;
const CODE_FENCE_RE = /^```[\s\S]*```$/;
const CODE_SHEBANG_RE = /^#![^\n]+/;
const CODE_KEYWORD_RE =
  /\b(function|const|let|var|import|export|class|interface|type|def|fn|pub|struct|return|async|await|SELECT|FROM|WHERE)\b/;
const CODE_SYNTAX_RE = /(=>|;|\{\s*[\s\S]*\}|\(\s*[^)]*\)\s*[:{]|<\/[a-zA-Z][^>]*>)/;

/**
 * Classify clipboard text into an actionable UX subkind (`url`, `otp`, `json`, `code`, or `text`).
 */
export function detectTextSubkind(text: string): TextSubkind {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "text";

  if (!/\s/.test(trimmed) && HTTP_URL_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0) {
        return "url";
      }
    } catch {
      /* Not a valid URL; continue checking other subkinds. */
    }
  }

  if (OTP_NUMERIC_RE.test(trimmed) || OTP_SPLIT_RE.test(trimmed)) {
    return "otp";
  }

  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        return "json";
      }
    } catch {
      /* Not valid JSON; continue checking code/text. */
    }
  }

  if (
    CODE_FENCE_RE.test(trimmed) ||
    CODE_SHEBANG_RE.test(trimmed) ||
    (CODE_KEYWORD_RE.test(trimmed) && CODE_SYNTAX_RE.test(trimmed))
  ) {
    return "code";
  }

  return "text";
}

function resolveTimestamp(createdAt?: number): number {
  if (createdAt === undefined) return Date.now();
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new RangeError("createdAt must be a non-negative safe integer");
  }
  return createdAt;
}

async function executeCodecAttempt(
  codec: CompressionCodec,
  raw: Uint8Array,
  plan: CompressionPlan,
  mime?: string,
): Promise<{ data: Uint8Array; compression: CompressionCodec } | null> {
  if (codec === "none" || raw.length === 0) {
    return { data: raw, compression: "none" };
  }
  if (codec === "jxl-jpeg") {
    const jxl = await compressJxlJpeg(raw, {
      effort: plan.effort,
      minGainRatio: plan.minGainRatio,
    });
    return jxl !== null ? { data: jxl, compression: "jxl-jpeg" } : null;
  }
  if (codec === "brotli") {
    const brotli = await compressBrotli(raw, plan.quality);
    return brotli.length < raw.length * plan.minGainRatio
      ? { data: brotli, compression: "brotli" }
      : { data: raw, compression: "none" };
  }
  return smartCompress(raw, { mime });
}

async function applyCompressionPlan(
  raw: Uint8Array,
  plan: CompressionPlan,
  mime?: string,
): Promise<{ data: Uint8Array; compression: CompressionCodec }> {
  try {
    const primary = await executeCodecAttempt(plan.codec, raw, plan, mime);
    if (primary !== null) {
      return primary;
    }
  } catch {
    /* Fall through to fallbackCodec cleanly when primary WASM codec fails. */
  }

  if (plan.fallbackCodec && plan.fallbackCodec !== plan.codec) {
    try {
      const fallback = await executeCodecAttempt(plan.fallbackCodec, raw, plan, mime);
      if (fallback !== null) {
        return fallback;
      }
    } catch {
      /* Final fallback is uncompressed raw bytes. */
    }
  }
  return { data: raw, compression: "none" };
}

/**
 * Pack text, image, file, or multi-file bundle into a compact, verified v3 binary envelope.
 */
export async function packPayload(
  input: PackInput,
  opts: PackOptions = {},
): Promise<PackedPayload> {
  const createdAt = resolveTimestamp(input.createdAt);
  let raw: Uint8Array;
  let name: string | undefined;
  let mime: string | undefined;
  let fileCount: number | undefined;

  switch (input.kind) {
    case "text": {
      raw = utf8Encode(input.text);
      name = input.name !== undefined ? safeFileName(input.name) : undefined;
      mime = input.mime ?? "text/plain";
      break;
    }
    case "image": {
      raw = input.data;
      name = input.name !== undefined ? safeFileName(input.name) : undefined;
      mime = input.mime ?? "application/octet-stream";
      break;
    }
    case "file": {
      raw = input.data;
      name = safeFileName(input.name);
      mime = input.mime ?? "application/octet-stream";
      break;
    }
    case "bundle": {
      raw = bundleFiles(input.files);
      name = safeFileName(input.name ?? "bundle.zip");
      mime = "application/zip";
      fileCount = input.files.length;
      break;
    }
  }

  const rawDigest = sha256Bytes(raw);
  const hasPassphrase = opts.passphrase !== undefined && opts.passphrase.length > 0;
  const engine = opts.decisionEngine ?? defaultDecisionEngine;
  const compressionPlan = engine.decideCompression({
    kind: input.kind,
    rawBytes: raw.length,
    bytes: raw,
    name,
    mime,
    encrypted: hasPassphrase,
    compress: opts.compress !== false,
  });
  const compressed = await applyCompressionPlan(raw, compressionPlan, mime);

  const body = hasPassphrase
    ? await encryptBytes(compressed.data, opts.passphrase!)
    : compressed.data;

  const bytes = encodeEnvelope({
    kind: input.kind,
    compression: compressed.compression,
    encrypted: hasPassphrase,
    header: {
      n: name,
      m: mime,
      c: fileCount,
      o: raw.length,
      t: createdAt,
    },
    body,
    sha256: rawDigest,
  });

  const metadata: PayloadMetadata = {
    kind: input.kind,
    createdAt,
    originalBytes: raw.length,
    compressedBytes: bytes.length,
    compression: compressed.compression,
    encrypted: hasPassphrase,
  };
  if (name !== undefined) metadata.name = name;
  if (mime !== undefined) metadata.mime = mime;
  if (fileCount !== undefined) metadata.fileCount = fileCount;

  return {
    bytes,
    metadata,
    sha256: bytesToHex(rawDigest),
    advice: adviseTransport(bytes.length, input.kind),
  };
}

/**
 * Unpack, optionally decrypt, safely inflate, and SHA-256 verify a v3 binary envelope.
 */
export async function unpackPayload(
  bytes: Uint8Array,
  opts: UnpackOptions = {},
): Promise<DecodedPayload> {
  const env = decodeEnvelope(bytes);
  const maxBytes = opts.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;

  let afterCrypto: Uint8Array;
  if (env.encrypted) {
    if (!opts.passphrase) {
      throw new PassphraseRequiredError();
    }
    afterCrypto = await decryptBytes(env.body, opts.passphrase);
  } else {
    afterCrypto = env.body;
  }

  let raw: Uint8Array;
  if (env.compression === "deflate") {
    raw = safeInflate(afterCrypto, maxBytes);
  } else if (env.compression === "brotli") {
    raw = await safeDecompressBrotli(afterCrypto, maxBytes);
  } else if (env.compression === "jxl-jpeg") {
    raw = await decompressJxlJpeg(afterCrypto, maxBytes);
  } else {
    raw = afterCrypto;
  }

  if (raw.length !== env.header.o) {
    throw new EnvelopeIntegrityError(
      `Payload length mismatch (decoded ${raw.length} !== declared ${env.header.o})`,
    );
  }

  const actualDigest = sha256Bytes(raw);
  if (!constantTimeEqual(actualDigest, env.sha256)) {
    throw new EnvelopeIntegrityError();
  }

  const metadata: PayloadMetadata = {
    kind: env.kind,
    createdAt: env.header.t,
    originalBytes: raw.length,
    compressedBytes: bytes.length,
    compression: env.compression,
    encrypted: env.encrypted,
  };
  if (env.header.n !== undefined) metadata.name = env.header.n;
  if (env.header.m !== undefined) metadata.mime = env.header.m;
  if (env.header.c !== undefined) metadata.fileCount = env.header.c;

  const decoded: DecodedPayload = {
    metadata,
    data: raw,
    sha256: bytesToHex(env.sha256),
  };

  if (env.kind === "text") {
    decoded.text = utf8Decode(raw);
  } else if (env.kind === "bundle") {
    decoded.files = unbundleFiles(raw, {
      maxTotalBytes: maxBytes,
      maxFiles: opts.maxBundleFiles,
    });
  }

  return decoded;
}

export {
  ACOUSTIC_HARD_CAP_BYTES,
  ACOUSTIC_SOFT_CAP_BYTES,
  ACOUSTIC_SWEET_SPOT_BYTES,
  ACOUSTIC_THROUGHPUT_BPS,
  OPTICAL_THROUGHPUT_BPS,
  adviseTransport,
} from "./advisor";
export {
  BundleLimitError,
  MAX_BUNDLE_EXTRACTED_BYTES,
  MAX_BUNDLE_FILES,
  bundleFiles,
  inferMimeFromName,
  safeFileName,
  unbundleFiles,
  type BundleFileInput,
  type UnbundleOptions,
} from "./bundle";
export {
  DecompressionLimitError,
  MAX_DECOMPRESSED_BYTES,
  isIncompressibleMime,
  safeInflate,
  smartCompress,
  type SmartCompressOptions,
  type SmartCompressResult,
} from "./compress";
export {
  CRYPTO_IV_BYTES,
  CRYPTO_OVERHEAD_BYTES,
  CRYPTO_SALT_BYTES,
  CRYPTO_TAG_BYTES,
  PBKDF2_ITERATIONS,
  PassphraseRequiredError,
  WrongPassphraseError,
  decryptBytes,
  encryptBytes,
} from "./crypto";
export {
  ENVELOPE_FIXED_HEADER_BYTES,
  ENVELOPE_MAGIC_0,
  ENVELOPE_MAGIC_1,
  ENVELOPE_MAGIC_2,
  ENVELOPE_MIN_BYTES,
  ENVELOPE_SHA256_BYTES,
  ENVELOPE_VERSION,
  EnvelopeError,
  EnvelopeIntegrityError,
  decodeEnvelope,
  encodeEnvelope,
  inspectEnvelope,
  isEnvelopeV3,
  type DecodedEnvelope,
  type EncodeEnvelopeInput,
  type EnvelopeHeader,
  type EnvelopeInspection,
} from "./envelope";
export {
  BROTLI_LARGE_QUALITY,
  BROTLI_SHORT_QUALITY,
  BROTLI_SHORT_THRESHOLD_BYTES,
  JXL_JPEG_EFFORT,
  LOSSLESS_GAIN_RATIO,
  compressBrotli,
  compressJxlJpeg,
  decompressJxlJpeg,
  isJpegMagic,
  isJpegPayload,
  safeDecompressBrotli,
  setWasmCodecLoadersForTests,
  type BrotliCodecModule,
  type BrotliDecompressStreamLike,
  type BrotliStreamResultLike,
  type JxlJpegCodecModule,
} from "./wasm-codecs";
