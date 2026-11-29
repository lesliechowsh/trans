import { describe, expect, it } from "vitest";
import { PacketReceiver, decodeFrames, encodeFrame } from "../../../src/core/modem";
import { DATA_START, FRAME_SAMPLES } from "../../../src/core/modem/constants";
import { gaussian, impair, makePrng } from "../../../src/core/channel";
import { makePayload } from "./helpers";

describe("negative controls", () => {
  it("never reports a packet from pure Gaussian noise", () => {
    const prng = makePrng(123);
    const noise = new Float32Array(48_000 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = gaussian(prng) * 0.05;

    // Faint but above the in-band comparison threshold.
    expect(decodeFrames(noise).length).toBe(0);

    const receiver = new PacketReceiver({ onPacket: () => undefined });
    receiver.push(noise);
    expect(receiver.stats.framesSeen).toBe(0);
    expect(receiver.stats.framesDecoded).toBe(0);
  });

  it("never reports a packet from loud random audio", () => {
    const prng = makePrng(456);
    const noise = new Float32Array(48_000 * 2);
    for (let i = 0; i < noise.length; i++) noise[i] = (prng() * 2 - 1) * 0.8;

    const packets: Uint8Array[] = [];
    const receiver = new PacketReceiver({ onPacket: (p) => packets.push(p) });
    receiver.push(noise);
    expect(packets.length).toBe(0);
    expect(receiver.stats.framesDecoded).toBe(0);
  });

  it("does not emit packets from truncated frames", () => {
    const frame = encodeFrame(makePayload(77));
    for (const length of [1_000, 5_000, 40_000, 80_000]) {
      const packets = decodeFrames(frame.subarray(0, length));
      expect(packets.length, `prefix of ${length} samples`).toBe(0);
    }
  });

  it("detects a frame but drops it when the data section is destroyed", () => {
    const frame = encodeFrame(makePayload(78));
    // Keep the chirp and both training symbols; replace all data symbols.
    const corrupted = Float32Array.from(frame);
    const prng = makePrng(321);
    for (let i = DATA_START; i < FRAME_SAMPLES; i++) {
      corrupted[i] = (prng() * 2 - 1) * 0.8;
    }

    const packets: Uint8Array[] = [];
    const errors: string[] = [];
    const receiver = new PacketReceiver({
      onPacket: (p) => packets.push(p),
      onFrameError: (reason) => errors.push(reason),
    });
    receiver.push(corrupted);

    expect(packets.length).toBe(0);
    expect(receiver.stats.framesDecoded).toBe(0);
    expect(receiver.stats.framesFailed).toBeGreaterThan(0);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("never emits a corrupt payload near the waterfall", () => {
    // At 6 dB most frames fail RS and are dropped. If a frame survives, the
    // 1337 bytes must be bit-exact: the receiver never invents data.
    for (const seed of [11, 12, 13, 14, 15]) {
      const payload = makePayload(seed);
      const pcm = impair(encodeFrame(payload), { snrDb: 6, seed });
      const decoded = decodeFrames(pcm);
      expect(decoded.length).toBeLessThanOrEqual(1);
      for (const candidate of decoded) {
        expect(candidate.length).toBe(1337);
        expect(candidate).toEqual(payload);
      }
    }
  });
});
