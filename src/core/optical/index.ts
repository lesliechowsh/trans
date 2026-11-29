/**
 * Optical ("light code") text codec.
 *
 * A protocol packet travels in a QR code as ASCII:
 *
 *     "SD1." + base64url(packet)   // unpadded base64url
 *
 * The codec is deliberately transport-only: it validates its own framing (prefix,
 * alphabet, length) but leaves packet magic/CRC validation to `parsePacket`, which
 * the receiver runs next (defence in depth).
 *
 * Pure TypeScript: no Buffer and no DOM APIs.
 */

const PREFIX = "SD1.";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Reverse alphabet lookup, -1 for characters outside the base64url alphabet. */
const REVERSE: Int16Array = (() => {
  const table = new Int16Array(128);
  table.fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) table[ALPHABET.charCodeAt(i)] = i;
  return table;
})();

function decodeChar(code: number): number {
  return code < 128 ? REVERSE[code]! : -1;
}

/** Encode bytes as unpadded base64url. Works for every byte value. */
export function toBase64Url(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("bytes must be a Uint8Array");

  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      ALPHABET[(n >>> 18) & 63]! +
      ALPHABET[(n >>> 12) & 63]! +
      ALPHABET[(n >>> 6) & 63]! +
      ALPHABET[n & 63]!;
  }

  const remaining = bytes.length - i;
  if (remaining === 1) {
    const n = bytes[i]! << 16;
    out += ALPHABET[(n >>> 18) & 63]! + ALPHABET[(n >>> 12) & 63]!;
  } else if (remaining === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      ALPHABET[(n >>> 18) & 63]! +
      ALPHABET[(n >>> 12) & 63]! +
      ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

/**
 * Strict base64url decode (unpadded only). Throws on padding, characters outside the
 * base64url alphabet, impossible lengths, or non-canonical trailing bits.
 */
export function fromBase64Url(s: string): Uint8Array {
  if (typeof s !== "string") throw new TypeError("input must be a string");
  if (s.length % 4 === 1) {
    throw new Error("invalid base64url length");
  }

  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let offset = 0;

  for (let i = 0; i < s.length; i++) {
    const value = decodeChar(s.charCodeAt(i));
    if (value < 0) throw new Error("invalid base64url character");
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset++] = (buffer >>> bits) & 0xff;
    }
  }

  // Any bits left over from the final character must be zero, otherwise multiple
  // strings would decode to the same bytes (not a strict inverse).
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) {
    throw new Error("non-canonical base64url trailing bits");
  }
  return out;
}

/** "SD1." + base64url(packet), no padding. */
export function encodePacketToQrText(packet: Uint8Array): string {
  if (!(packet instanceof Uint8Array)) throw new TypeError("packet must be a Uint8Array");
  return PREFIX + toBase64Url(packet);
}

/**
 * Strict inverse of `encodePacketToQrText`. Returns null for a wrong/missing prefix,
 * invalid base64url characters or length, or an empty payload. Does not validate the
 * protocol header — feed the result to `parsePacket`.
 */
export function decodeQrTextToPacket(text: string): Uint8Array | null {
  if (typeof text !== "string") return null;
  if (!text.startsWith(PREFIX)) return null;
  const body = text.slice(PREFIX.length);
  if (body.length === 0) return null;
  try {
    const bytes = fromBase64Url(body);
    return bytes.length === 0 ? null : bytes;
  } catch {
    return null;
  }
}
