/** Shared fixtures for the PHY tests. */
import { makePrng } from "../../../src/core/channel";
import { PacketReceiver } from "../../../src/core/modem";
import { PHY_CAPACITY } from "../../../src/core/fec";

/** Deterministic pseudo-random payload of `length` bytes. */
export function makePayload(seed: number, length = PHY_CAPACITY): Uint8Array {
  const prng = makePrng(seed);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(prng() * 256);
  return out;
}

/** The payload as the PHY returns it: zero-padded to the 1337-byte slot. */
export function padToCapacity(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(PHY_CAPACITY);
  out.set(payload);
  return out;
}

export function concatFrames(frames: Float32Array[]): Float32Array {
  const total = frames.reduce((n, f) => n + f.length, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}

/** Feed PCM in the given repeating chunk sizes, returning decoded payloads. */
export function decodeInChunks(
  pcm: Float32Array,
  chunkSizes: number[],
): Uint8Array[] {
  const packets: Uint8Array[] = [];
  const receiver = new PacketReceiver({ onPacket: (p) => packets.push(p) });
  let at = 0;
  let i = 0;
  while (at < pcm.length) {
    const size = Math.min(chunkSizes[i % chunkSizes.length]!, pcm.length - at);
    receiver.push(pcm.subarray(at, at + size));
    at += size;
    i++;
  }
  return packets;
}
