import CRC32 from "crc-32";

/**
 * Recompute the CRC of a (possibly hand-mutated) packet so parser tests exercise
 * semantic validation rather than being short-circuited by the CRC gate.
 *
 * Interprets the payload length from the header, exactly like `parsePacket`.
 */
export function reseal(packet: Uint8Array): Uint8Array {
  const out = Uint8Array.from(packet);
  const payloadLen = (out[12]! << 8) | out[13]!;
  const end = Math.min(out.length, 20 + payloadLen);
  const crc =
    CRC32.buf(out.subarray(20, Math.max(20, end)), CRC32.buf(out.subarray(0, 16))) >>> 0;
  out[16] = (crc >>> 24) & 0xff;
  out[17] = (crc >>> 16) & 0xff;
  out[18] = (crc >>> 8) & 0xff;
  out[19] = crc & 0xff;
  return out;
}
