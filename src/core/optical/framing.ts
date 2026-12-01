/**
 * Compact SD2 optical QR wire framing using QR Alphanumeric Mode (Base45).
 *
 * Two frame types share the uppercase alphanumeric prefix space:
 *  - `"SD2S:" + base45(payload || crc32_be)` — Single-Frame Static QR fast-path
 *    carrying a complete packed envelope plus 4-byte CRC32 integrity check.
 *  - `"SD2F:" + base45(fountainPacket)`      — Multi-Frame RaptorQ Fountain
 *    droplet (the fountain packet carries its own header and CRC32).
 *
 * Pure TypeScript — zero DOM dependencies.
 */

import CRC32 from "crc-32";
import { fromBase45, toBase45 } from "./base45";

export const OPTICAL_SINGLE_PREFIX = "SD2S:";
export const OPTICAL_FOUNTAIN_PREFIX = "SD2F:";

export type OpticalFrameKind = "single" | "fountain";

export interface DecodedOpticalFrame {
  readonly kind: OpticalFrameKind;
  readonly payload: Uint8Array;
}

const SINGLE_CRC_BYTES = 4;

function writeU32Be(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readU32Be(source: Uint8Array, offset: number): number {
  return (
    ((source[offset]! << 24) |
      (source[offset + 1]! << 16) |
      (source[offset + 2]! << 8) |
      source[offset + 3]!) >>>
    0
  );
}

/**
 * Encode a binary payload into an SD2 QR-Alphanumeric frame string.
 * Throws `TypeError` for non-`Uint8Array` payloads and `RangeError` for empty payloads.
 */
export function encodeOpticalText(kind: OpticalFrameKind, payload: Uint8Array): string {
  if (!(payload instanceof Uint8Array)) {
    throw new TypeError("payload must be a Uint8Array");
  }
  if (payload.length === 0) {
    throw new RangeError("optical payload must not be empty");
  }
  if (kind === "single") {
    const wire = new Uint8Array(payload.length + SINGLE_CRC_BYTES);
    wire.set(payload, 0);
    const crc = CRC32.buf(payload) >>> 0;
    writeU32Be(wire, payload.length, crc);
    return OPTICAL_SINGLE_PREFIX + toBase45(wire);
  }
  return OPTICAL_FOUNTAIN_PREFIX + toBase45(payload);
}

/**
 * Strict inverse of `encodeOpticalText`.
 *
 * Returns `null` cleanly for foreign QR codes, empty bodies, invalid or
 * non-canonical Base45, or CRC32 mismatches on `"SD2S:"` single frames.
 */
export function decodeOpticalText(text: string): DecodedOpticalFrame | null {
  if (typeof text !== "string") return null;

  let kind: OpticalFrameKind;
  let body: string;
  if (text.startsWith(OPTICAL_SINGLE_PREFIX)) {
    kind = "single";
    body = text.slice(OPTICAL_SINGLE_PREFIX.length);
  } else if (text.startsWith(OPTICAL_FOUNTAIN_PREFIX)) {
    kind = "fountain";
    body = text.slice(OPTICAL_FOUNTAIN_PREFIX.length);
  } else {
    return null;
  }

  if (body.length === 0) return null;

  let bytes: Uint8Array;
  try {
    bytes = fromBase45(body);
  } catch {
    return null;
  }

  if (kind === "single") {
    if (bytes.length <= SINGLE_CRC_BYTES) return null;
    const payloadEnd = bytes.length - SINGLE_CRC_BYTES;
    const payload = bytes.subarray(0, payloadEnd);
    const storedCrc = readU32Be(bytes, payloadEnd);
    const computedCrc = CRC32.buf(payload) >>> 0;
    if (storedCrc !== computedCrc) return null;
    return { kind: "single", payload: payload.slice() };
  }

  return { kind: "fountain", payload: bytes };
}
