/**
 * Strict RFC 9285 Base45 codec built on `base45-ts`.
 *
 * Base45 maps 1:1 to ISO/IEC 18004 QR Alphanumeric Mode (5.5 bits/char),
 * costing only 8.25 bits/byte (+3.1% overhead vs raw binary, compared to
 * +33.3% for base64url in Byte Mode) while staying 100% ASCII-safe across
 * native `BarcodeDetector` and `zxing-wasm`.
 *
 * `base45-ts@1.0.3` does not reject out-of-range triplets (> 65535, e.g. "ZZZ")
 * or trailing pairs (> 255, e.g. "ZZ"), silently wrapping via bit truncation.
 * We enforce a strict canonical round-trip check on decode so every accepted
 * Base45 string is the unique RFC 9285 representation of its bytes.
 *
 * Pure TypeScript — zero DOM dependencies.
 */

import { decode as rawBase45Decode, encode as rawBase45Encode } from "base45-ts";

export const BASE45_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

/** Encode arbitrary bytes to canonical RFC 9285 Base45. */
export function toBase45(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("bytes must be a Uint8Array");
  }
  return rawBase45Encode(bytes);
}

/**
 * Strict RFC 9285 Base45 decode. Rejects non-strings, invalid lengths
 * (`length % 3 === 1`), out-of-alphabet characters, and non-canonical overflow
 * sequences (e.g. `"ZZZ"` or `"ZZ"`).
 */
export function fromBase45(text: string): Uint8Array {
  if (typeof text !== "string") {
    throw new TypeError("input must be a string");
  }
  if (text.length === 0) return new Uint8Array(0);
  const decoded = rawBase45Decode(text);
  if (rawBase45Encode(decoded) !== text) {
    throw new Error("non-canonical base45 sequence (value overflow)");
  }
  return decoded;
}
