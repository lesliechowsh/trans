import { describe, expect, it } from "vitest";
import { MODEM, decodeFrames, encodeFrame } from "../../../src/core/modem";
import { FRAME_SAMPLES, PEAK_AMPLITUDE } from "../../../src/core/modem/constants";
import { gaussian, makePrng } from "../../../src/core/channel";
import { concatFrames, makePayload, padToCapacity } from "./helpers";

function withLeadingSamples(
  frame: Float32Array,
  count: number,
  fill: (i: number) => number,
): Float32Array {
  const out = new Float32Array(count + frame.length);
  for (let i = 0; i < count; i++) out[i] = fill(i);
  out.set(frame, count);
  return out;
}

describe("ideal-channel modem", () => {
  it("advertises the contract's frame geometry", () => {
    expect(MODEM.sampleRate).toBe(48_000);
    expect(MODEM.frameSamples).toBe(206_352);
    expect(MODEM.phyCapacity).toBe(1337);
    expect(MODEM.frameDurationSec).toBeCloseTo(206_352 / 48_000, 12);
    expect(FRAME_SAMPLES).toBe(MODEM.frameSamples);
  });

  it("emits a finite, peak-normalised frame", () => {
    const frame = encodeFrame(makePayload(1));
    expect(frame).toBeInstanceOf(Float32Array);
    expect(frame.length).toBe(FRAME_SAMPLES);
    let peak = 0;
    let finite = true;
    for (let i = 0; i < frame.length; i++) {
      const v = frame[i]!;
      if (!Number.isFinite(v)) finite = false;
      peak = Math.max(peak, Math.abs(v));
    }
    expect(finite).toBe(true);
    expect(peak).toBeLessThanOrEqual(PEAK_AMPLITUDE + 1e-6);
    expect(peak).toBeGreaterThan(0.9);
  });

  it("decodes payloads of every boundary size exactly", () => {
    for (const size of [0, 1, 2, 17, 190, 191, 192, 255, 600, 1000, 1336, 1337]) {
      const payload = makePayload(1000 + size, size);
      const decoded = decodeFrames(encodeFrame(payload));
      expect(decoded.length, `payload size ${size}`).toBe(1);
      expect(decoded[0], `payload size ${size}`).toEqual(padToCapacity(payload));
    }
  });

  it("decodes three concatenated frames in order", () => {
    const payloads = [makePayload(11, 1), makePayload(12, 600), makePayload(13, 1337)];
    const pcm = concatFrames(payloads.map((p) => encodeFrame(p)));
    const decoded = decodeFrames(pcm);
    expect(decoded.length).toBe(3);
    decoded.forEach((got, i) => expect(got).toEqual(padToCapacity(payloads[i]!)));
  });

  it("finds frames after leading silence", () => {
    const payload = makePayload(21, 1337);
    const pcm = withLeadingSamples(encodeFrame(payload), 1234, () => 0);
    const decoded = decodeFrames(pcm);
    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(payload);
  });

  it("finds frames after low-level leading noise", () => {
    const payload = makePayload(22, 700);
    const prng = makePrng(4242);
    const noise = new Float32Array(1234);
    for (let i = 0; i < noise.length; i++) noise[i] = gaussian(prng) * 0.002;
    const pcm = new Float32Array(noise.length + FRAME_SAMPLES);
    pcm.set(noise);
    pcm.set(encodeFrame(payload), noise.length);
    const decoded = decodeFrames(pcm);
    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(padToCapacity(payload));
  });

  it("ignores trailing samples after a frame", () => {
    const payload = makePayload(23, 1337);
    const frame = encodeFrame(payload);
    const pcm = new Float32Array(frame.length + 5000);
    pcm.set(frame);
    const decoded = decodeFrames(pcm);
    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(payload);
  });

  it("rejects a payload larger than the PHY slot", () => {
    expect(() => encodeFrame(new Uint8Array(1338))).toThrow(RangeError);
  });
});
