import { sha256 } from "@noble/hashes/sha2.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");
const strictTextDecoder = new TextDecoder("utf-8", { fatal: true });

/** UTF-8 encode a string. Empty strings produce an empty view. */
export function utf8Encode(value: string): Uint8Array {
  return textEncoder.encode(value);
}

/** UTF-8 decode bytes. Invalid sequences become U+FFFD (the raw bytes are still hash-verified). */
export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

/**
 * Strict UTF-8 decode for structured fields (manifests). Throws on malformed
 * bytes instead of silently substituting U+FFFD, which would make the decoded
 * manifest diverge from the bytes on the wire.
 */
export function utf8DecodeStrict(bytes: Uint8Array): string {
  return strictTextDecoder.decode(bytes);
}

/** Lowercase hexadecimal representation of a byte array. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** Raw 32-byte SHA-256 digest of `data`. */
export function sha256Bytes(data: Uint8Array): Uint8Array {
  return sha256(data);
}

/** Lowercase hex SHA-256 digest of `data`. */
export function sha256Hex(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}

/** Constant-time equality check for fixed-size byte arrays such as hashes. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}
