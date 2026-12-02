import { bytesToHex, utf8DecodeStrict, utf8Encode } from "../protocol/codec";
import type { CompressionCodec, PayloadKind, PayloadMetadata } from "../protocol/types";

/**
 * Compact binary v3 envelope wire format:
 *
 *   0..3        "SD3" magic (0x53 0x44 0x33)
 *   3           version = 0x01
 *   4           flags:
 *                 bit 0 (0x01): deflate compressed
 *                 bit 1 (0x02): AES-256-GCM encrypted
 *                 bits 2..3   : kind (0=text, 1=image, 2=file, 3=bundle)
 *                 bit 4 (0x10): brotli compressed
 *                 bit 5 (0x20): bit-exact lossless JXL-JPEG recompressed
 *                 bits 6..7   : reserved (must be 0; at most one compression bit may be set)
 *   5..7        headerLen (u16 BE)
 *   7..7+H      UTF-8 JSON metadata `{ n?, m?, c?, o, t }`
 *   7+H..N-32   body bytes (raw / compressed / encrypted)
 *   N-32..N     32-byte SHA-256 digest of unencrypted raw payload
 */

export const ENVELOPE_MAGIC_0 = 0x53; // "S"
export const ENVELOPE_MAGIC_1 = 0x44; // "D"
export const ENVELOPE_MAGIC_2 = 0x33; // "3"
export const ENVELOPE_VERSION = 0x01;
export const ENVELOPE_FIXED_HEADER_BYTES = 7;
export const ENVELOPE_SHA256_BYTES = 32;
export const ENVELOPE_MIN_BYTES = ENVELOPE_FIXED_HEADER_BYTES + ENVELOPE_SHA256_BYTES; // 39

const FLAG_DEFLATE = 0x01;
const FLAG_AES_GCM = 0x02;
const FLAG_KIND_SHIFT = 2;
const FLAG_KIND_MASK = 0x03;
const FLAG_BROTLI = 0x10;
const FLAG_JXL_JPEG = 0x20;
const FLAG_RESERVED_MASK = 0xc0;

const KIND_TO_CODE: Readonly<Record<PayloadKind, number>> = {
  text: 0,
  image: 1,
  file: 2,
  bundle: 3,
};

const CODE_TO_KIND: readonly PayloadKind[] = ["text", "image", "file", "bundle"];

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

export class EnvelopeIntegrityError extends EnvelopeError {
  constructor(message = "Envelope SHA-256 integrity check failed") {
    super(message);
    this.name = "EnvelopeIntegrityError";
  }
}

export interface EnvelopeHeader {
  n?: string;
  m?: string;
  c?: number;
  o: number;
  t: number;
}

export interface EncodeEnvelopeInput {
  kind: PayloadKind;
  compression: CompressionCodec;
  encrypted: boolean;
  header: EnvelopeHeader;
  body: Uint8Array;
  sha256: Uint8Array;
}

export interface DecodedEnvelope {
  version: number;
  kind: PayloadKind;
  compression: CompressionCodec;
  encrypted: boolean;
  needsPassphrase: boolean;
  header: EnvelopeHeader;
  body: Uint8Array;
  sha256: Uint8Array;
}

export interface EnvelopeInspection {
  metadata: PayloadMetadata;
  needsPassphrase: boolean;
  sha256: string;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Fast structural check for the v3 `"SD3"` magic, version byte, and minimum length. */
export function isEnvelopeV3(bytes: Uint8Array): boolean {
  return (
    bytes.length >= ENVELOPE_MIN_BYTES &&
    bytes[0] === ENVELOPE_MAGIC_0 &&
    bytes[1] === ENVELOPE_MAGIC_1 &&
    bytes[2] === ENVELOPE_MAGIC_2 &&
    bytes[3] === ENVELOPE_VERSION
  );
}

/** Encode metadata, flags, body, and trailing 32-byte SHA-256 into a v3 binary envelope. */
export function encodeEnvelope(input: EncodeEnvelopeInput): Uint8Array {
  if (input.sha256.length !== ENVELOPE_SHA256_BYTES) {
    throw new RangeError(`sha256 must be ${ENVELOPE_SHA256_BYTES} bytes`);
  }
  if (!isNonNegativeSafeInt(input.header.o)) {
    throw new RangeError("header.o must be a non-negative safe integer");
  }
  if (!isNonNegativeSafeInt(input.header.t)) {
    throw new RangeError("header.t must be a non-negative safe integer");
  }
  if (input.header.c !== undefined && (!isNonNegativeSafeInt(input.header.c) || input.header.c < 1)) {
    throw new RangeError("header.c must be a positive safe integer");
  }

  const compactHeader: EnvelopeHeader = {
    o: input.header.o,
    t: input.header.t,
  };
  if (input.header.n !== undefined) compactHeader.n = input.header.n;
  if (input.header.m !== undefined) compactHeader.m = input.header.m;
  if (input.header.c !== undefined) compactHeader.c = input.header.c;

  const headerBytes = utf8Encode(JSON.stringify(compactHeader));
  if (headerBytes.length > 0xffff) {
    throw new RangeError(`Envelope header JSON too large (${headerBytes.length} > 65535 bytes)`);
  }

  const compressionFlag =
    input.compression === "deflate"
      ? FLAG_DEFLATE
      : input.compression === "brotli"
        ? FLAG_BROTLI
        : input.compression === "jxl-jpeg"
          ? FLAG_JXL_JPEG
          : 0;

  const flags =
    compressionFlag |
    (input.encrypted ? FLAG_AES_GCM : 0) |
    ((KIND_TO_CODE[input.kind] & FLAG_KIND_MASK) << FLAG_KIND_SHIFT);

  const totalLen =
    ENVELOPE_FIXED_HEADER_BYTES + headerBytes.length + input.body.length + ENVELOPE_SHA256_BYTES;
  const out = new Uint8Array(totalLen);
  out[0] = ENVELOPE_MAGIC_0;
  out[1] = ENVELOPE_MAGIC_1;
  out[2] = ENVELOPE_MAGIC_2;
  out[3] = ENVELOPE_VERSION;
  out[4] = flags;
  out[5] = (headerBytes.length >>> 8) & 0xff;
  out[6] = headerBytes.length & 0xff;
  out.set(headerBytes, ENVELOPE_FIXED_HEADER_BYTES);
  out.set(input.body, ENVELOPE_FIXED_HEADER_BYTES + headerBytes.length);
  out.set(input.sha256, totalLen - ENVELOPE_SHA256_BYTES);
  return out;
}

/** Parse and validate a v3 binary envelope without decrypting or inflating its body. */
export function decodeEnvelope(bytes: Uint8Array): DecodedEnvelope {
  if (bytes.length < ENVELOPE_MIN_BYTES) {
    throw new EnvelopeError(`Envelope too short (${bytes.length} < ${ENVELOPE_MIN_BYTES} bytes)`);
  }
  if (
    bytes[0] !== ENVELOPE_MAGIC_0 ||
    bytes[1] !== ENVELOPE_MAGIC_1 ||
    bytes[2] !== ENVELOPE_MAGIC_2
  ) {
    throw new EnvelopeError("Invalid envelope magic");
  }
  const version = bytes[3]!;
  if (version !== ENVELOPE_VERSION) {
    throw new EnvelopeError(`Unsupported envelope version: ${version}`);
  }

  const flags = bytes[4]!;
  if ((flags & FLAG_RESERVED_MASK) !== 0) {
    throw new EnvelopeError("Invalid envelope flags: reserved bits set");
  }
  const hasDeflate = (flags & FLAG_DEFLATE) !== 0;
  const hasBrotli = (flags & FLAG_BROTLI) !== 0;
  const hasJxlJpeg = (flags & FLAG_JXL_JPEG) !== 0;
  const compressionBits = (hasDeflate ? 1 : 0) + (hasBrotli ? 1 : 0) + (hasJxlJpeg ? 1 : 0);
  if (compressionBits > 1) {
    throw new EnvelopeError("Invalid envelope flags: multiple compression bits set");
  }
  const compression: CompressionCodec = hasDeflate
    ? "deflate"
    : hasBrotli
      ? "brotli"
      : hasJxlJpeg
        ? "jxl-jpeg"
        : "none";
  const encrypted = (flags & FLAG_AES_GCM) !== 0;
  const kind = CODE_TO_KIND[(flags >> FLAG_KIND_SHIFT) & FLAG_KIND_MASK]!;

  const headerLen = ((bytes[5]! << 8) | bytes[6]!) >>> 0;
  const bodyStart = ENVELOPE_FIXED_HEADER_BYTES + headerLen;
  const bodyEnd = bytes.length - ENVELOPE_SHA256_BYTES;
  if (bodyStart > bodyEnd) {
    throw new EnvelopeError("Envelope header length exceeds buffer bounds");
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(utf8DecodeStrict(bytes.subarray(ENVELOPE_FIXED_HEADER_BYTES, bodyStart)));
  } catch {
    throw new EnvelopeError("Malformed envelope header JSON");
  }
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
    throw new EnvelopeError("Envelope header must be a JSON object");
  }

  const obj = rawJson as Record<string, unknown>;
  const o = obj["o"];
  const t = obj["t"];
  const n = obj["n"];
  const m = obj["m"];
  const c = obj["c"];

  if (!isNonNegativeSafeInt(o)) {
    throw new EnvelopeError("Envelope header missing valid originalBytes (o)");
  }
  if (!isNonNegativeSafeInt(t)) {
    throw new EnvelopeError("Envelope header missing valid createdAt (t)");
  }
  if (n !== undefined && typeof n !== "string") {
    throw new EnvelopeError("Envelope header name (n) must be a string");
  }
  if (m !== undefined && typeof m !== "string") {
    throw new EnvelopeError("Envelope header mime (m) must be a string");
  }
  if (c !== undefined && (!isNonNegativeSafeInt(c) || c < 1)) {
    throw new EnvelopeError("Envelope header fileCount (c) must be a positive integer");
  }

  const header: EnvelopeHeader = { o, t };
  if (n !== undefined) header.n = n;
  if (m !== undefined) header.m = m;
  if (c !== undefined) header.c = c;

  return {
    version,
    kind,
    compression,
    encrypted,
    needsPassphrase: encrypted,
    header,
    body: bytes.slice(bodyStart, bodyEnd),
    sha256: bytes.slice(bodyEnd),
  };
}

/**
 * Inspect an envelope's public metadata and whether a passphrase is required,
 * without decrypting or decompressing the body.
 */
export function inspectEnvelope(bytes: Uint8Array): EnvelopeInspection {
  const decoded = decodeEnvelope(bytes);
  const metadata: PayloadMetadata = {
    kind: decoded.kind,
    createdAt: decoded.header.t,
    originalBytes: decoded.header.o,
    compressedBytes: bytes.length,
    compression: decoded.compression,
    encrypted: decoded.encrypted,
  };
  if (decoded.header.n !== undefined) metadata.name = decoded.header.n;
  if (decoded.header.m !== undefined) metadata.mime = decoded.header.m;
  if (decoded.header.c !== undefined) metadata.fileCount = decoded.header.c;

  return {
    metadata,
    needsPassphrase: decoded.needsPassphrase,
    sha256: bytesToHex(decoded.sha256),
  };
}
