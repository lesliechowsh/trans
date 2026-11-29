import CRC32 from "crc-32";
import type { ParsedPacket } from "./types";

/** Link-layer limits. Values are authoritative (see docs/CONTRACTS.md). */
export const PROTOCOL = {
  maxPayload: 1317,
  maxMessageBytes: 4 * 1024 * 1024,
  headerSize: 20,
} as const;

/** Bytes carried by one PHY frame (20-byte header + at most 1317 payload bytes). */
export const FRAME_CAPACITY = 1337;

/** Header flag bit: this packet's payload is a manifest. All other bits are reserved. */
export const FLAG_MANIFEST = 0x01;

export const PROTOCOL_VERSION = 1;

/** Maximum number of data chunks for a 4 MiB message with 1317-byte chunks. */
export const MAX_CHUNKS = Math.ceil(PROTOCOL.maxMessageBytes / PROTOCOL.maxPayload);

const MAGIC_0 = 0x53; // "S"
const MAGIC_1 = 0x44; // "D"

function assertIntegerInRange(value: number, max: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${field} must be an integer in [0, ${max}], got ${String(value)}`);
  }
}

function writeU16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

/**
 * Build one protocol packet: 20-byte big-endian header + payload.
 *
 * CRC32 (IEEE 802.3, via `crc-32`) is computed over header bytes [0, 16) followed by
 * the payload, converted to unsigned, and written big-endian at bytes [16, 20).
 *
 * Throws RangeError for out-of-range header fields or payloads larger than 1317 bytes.
 */
export function buildPacket(p: {
  msgId: number;
  seq: number;
  total: number;
  flags: number;
  payload: Uint8Array;
}): Uint8Array {
  if (!(p.payload instanceof Uint8Array)) {
    throw new TypeError("payload must be a Uint8Array");
  }
  if (p.payload.length > PROTOCOL.maxPayload) {
    throw new RangeError(
      `payload is ${p.payload.length} bytes; maximum is ${PROTOCOL.maxPayload}`,
    );
  }
  assertIntegerInRange(p.msgId, 0xffffffff, "msgId");
  assertIntegerInRange(p.seq, 0xffff, "seq");
  assertIntegerInRange(p.total, 0xffff, "total");
  // Encode any u8 flags; reserved-bit validation belongs to the parser. Outgoing
  // messages only ever use 0 or FLAG_MANIFEST.
  assertIntegerInRange(p.flags, 0xff, "flags");

  const out = new Uint8Array(PROTOCOL.headerSize + p.payload.length);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = PROTOCOL_VERSION;
  out[3] = p.flags;
  writeU32(out, 4, p.msgId);
  writeU16(out, 8, p.seq);
  writeU16(out, 10, p.total);
  writeU16(out, 12, p.payload.length);
  writeU16(out, 14, 0);
  // Bytes [16, 20) are still zero; the CRC does not cover itself.
  const crc = CRC32.buf(p.payload, CRC32.buf(out.subarray(0, 16))) >>> 0;
  writeU32(out, 16, crc);
  out.set(p.payload, PROTOCOL.headerSize);
  return out;
}

/**
 * Parse and validate a protocol packet.
 *
 * Accepts an exact packet (`bytes.length === 20 + payloadLen`) or a PHY frame padded
 * with zero bytes up to FRAME_CAPACITY. Trailing non-zero bytes are rejected so that
 * only the documented zero padding is tolerated. Returns null for any invalid input:
 * short/oversized buffers, bad magic/version/reserved fields, invalid payload length,
 * non-zero trailing padding, or CRC mismatch.
 */
export function parsePacket(bytes: Uint8Array): ParsedPacket | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length < PROTOCOL.headerSize || bytes.length > FRAME_CAPACITY) return null;
  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1) return null;
  if (bytes[2] !== PROTOCOL_VERSION) return null;

  const flags = bytes[3]!;
  if (flags !== 0 && flags !== FLAG_MANIFEST) return null;

  const seq = readU16(bytes, 8);
  const total = readU16(bytes, 10);
  const payloadLen = readU16(bytes, 12);
  const reserved = readU16(bytes, 14);

  if (reserved !== 0) return null;
  if (payloadLen > PROTOCOL.maxPayload) return null;

  const payloadEnd = PROTOCOL.headerSize + payloadLen;
  if (payloadEnd > FRAME_CAPACITY) return null;
  if (bytes.length < payloadEnd) return null;

  // PHY zero-pads short packets up to the frame capacity. Anything else after the
  // declared payload is not part of this packet.
  for (let i = payloadEnd; i < bytes.length; i++) {
    if (bytes[i] !== 0) return null;
  }

  const storedCrc = readU32(bytes, 16);
  const computedCrc =
    CRC32.buf(
      bytes.subarray(PROTOCOL.headerSize, payloadEnd),
      CRC32.buf(bytes.subarray(0, 16)),
    ) >>> 0;
  if (storedCrc !== computedCrc) return null;

  const msgId = readU32(bytes, 4);
  const payload = bytes.slice(PROTOCOL.headerSize, payloadEnd);
  return { msgId, seq, total, flags, payload };
}
