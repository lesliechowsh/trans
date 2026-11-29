import { buildPacket, FLAG_MANIFEST, utf8Encode } from "../../../src/core/protocol";

export const FIXED_MSG_ID = 0x12345678;
export const FIXED_CREATED_AT = 1_700_000_000_000;

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

/** Deterministic pseudo-random bytes (mulberry32), independent of wall clock. */
export function patternBytes(size: number, seed = 0x9e3779b9): Uint8Array {
  let a = seed >>> 0;
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return out;
}

/** Zero-pad a packet to the PHY frame capacity, as the sound modem does. */
export function zeroPadToFrame(packet: Uint8Array, capacity = 1337): Uint8Array {
  if (packet.length > capacity) throw new Error("packet too long to pad");
  const out = new Uint8Array(capacity);
  out.set(packet);
  return out;
}

/** Build a manifest packet from an arbitrary JSON-serialisable object. */
export function rawManifestPacket(obj: unknown, headerMsgId: number): Uint8Array {
  return buildPacket({
    msgId: headerMsgId,
    seq: 0,
    total: 0,
    flags: FLAG_MANIFEST,
    payload: utf8Encode(JSON.stringify(obj)),
  });
}

/** Build a manifest packet from raw (possibly invalid) JSON text. */
export function rawManifestPacketFromText(text: string, headerMsgId: number): Uint8Array {
  return buildPacket({
    msgId: headerMsgId,
    seq: 0,
    total: 0,
    flags: FLAG_MANIFEST,
    payload: utf8Encode(text),
  });
}
