/**
 * Public PHY API (see docs/CONTRACTS.md, "PHY public API").
 */
import { PHY_CAPACITY, FRAME_SAMPLES, FS, DEFAULT_BAND_ID } from "./constants";
import { PacketReceiver } from "./rx";

export { PacketReceiver };
export { encodeFrame } from "./tx";
export { DEFAULT_BAND_ID, PHY_BANDS } from "./constants";
export type { BandId, PhyBand } from "./constants";
export type { PacketReceiverOptions, ReceiverStats } from "./rx";

export interface FrameInfo {
  samples: Float32Array;
  durationSec: number;
}

/**
 * Fixed modem characteristics.
 *
 * `testedSnrDb` reflects the SNR at which seeded AWGN trials are bit-exact in
 * this implementation; see tests/unit/modem/awgn.test.ts.
 */
export const MODEM = {
  sampleRate: FS,
  frameSamples: FRAME_SAMPLES,
  phyCapacity: PHY_CAPACITY,
  frameDurationSec: FRAME_SAMPLES / FS,
  testedSnrDb: 10,
  defaultBand: DEFAULT_BAND_ID,
} as const;

/**
 * Offline convenience: decode every complete frame in `samples`, returning the
 * RS-decoded 1337-byte payloads in order. Frames that fail to decode are
 * skipped silently (the streaming receiver can report them via onFrameError).
 */
export function decodeFrames(samples: Float32Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const receiver = new PacketReceiver({ onPacket: (payload) => out.push(payload) });
  receiver.push(samples);
  return out;
}
