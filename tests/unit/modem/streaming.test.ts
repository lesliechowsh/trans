import { describe, expect, it } from "vitest";
import { PacketReceiver, decodeFrames, encodeFrame } from "../../../src/core/modem";
import { FRAME_SAMPLES } from "../../../src/core/modem/constants";
import { gaussian, makePrng } from "../../../src/core/channel";
import {
  concatFrames,
  decodeInChunks,
  makePayload,
  padToCapacity,
} from "./helpers";

describe("streaming PacketReceiver", () => {
  it("decodes multiple frames from awkward chunk sizes", () => {
    const payloads = [makePayload(51, 1), makePayload(52, 500), makePayload(53, 1337)];
    const pcm = concatFrames(payloads.map((p) => encodeFrame(p)));
    // Includes one sample at a time, odd sizes, and sizes larger than a chunk.
    const decoded = decodeInChunks(pcm, [1, 7, 511, 1024, 4096, 333, 1500]);
    expect(decoded.length).toBe(3);
    decoded.forEach((got, i) => expect(got).toEqual(padToCapacity(payloads[i]!)));
  });

  it("works when pushed one sample at a time", () => {
    const payload = makePayload(54, 300);
    const frame = encodeFrame(payload);
    const packets: Uint8Array[] = [];
    const receiver = new PacketReceiver({ onPacket: (p) => packets.push(p) });
    for (let i = 0; i < frame.length; i++) {
      receiver.push(frame.subarray(i, i + 1));
    }
    expect(packets.length).toBe(1);
    expect(packets[0]).toEqual(padToCapacity(payload));
    const stats = receiver.stats;
    expect(stats.framesSeen).toBe(1);
    expect(stats.framesDecoded).toBe(1);
    expect(stats.framesFailed).toBe(0);
  });

  it("keeps a partially pushed frame buffered until enough audio arrives", () => {
    const payload = makePayload(55, 1337);
    const frame = encodeFrame(payload);
    const packets: Uint8Array[] = [];
    const receiver = new PacketReceiver({ onPacket: (p) => packets.push(p) });

    receiver.push(frame.subarray(0, 50_000));
    expect(packets.length).toBe(0);

    receiver.push(frame.subarray(50_000));
    expect(packets.length).toBe(1);
    expect(packets[0]).toEqual(payload);
    expect(receiver.stats.bufferedSamples).toBeLessThan(FRAME_SAMPLES);
  });

  it("keeps its buffer bounded across a long stream", () => {
    const frame = encodeFrame(makePayload(56));
    const receiver = new PacketReceiver({ onPacket: () => undefined });
    for (let i = 0; i < 4; i++) {
      receiver.push(frame);
      expect(receiver.stats.bufferedSamples).toBeLessThan(FRAME_SAMPLES);
    }
    expect(receiver.stats.framesDecoded).toBe(4);
  });

  it("reports no frames for pure noise", () => {
    const prng = makePrng(99);
    const noise = new Float32Array(48_000 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = gaussian(prng) * 0.05;

    const packets: Uint8Array[] = [];
    const receiver = new PacketReceiver({ onPacket: (p) => packets.push(p) });
    receiver.push(noise);
    expect(packets.length).toBe(0);
    expect(receiver.stats.framesSeen).toBe(0);
    expect(receiver.stats.framesDecoded).toBe(0);
    expect(decodeFrames(noise).length).toBe(0);
  });

  it("reset clears buffered audio and statistics", () => {
    const receiver = new PacketReceiver({ onPacket: () => undefined });
    receiver.push(encodeFrame(makePayload(57)));
    expect(receiver.stats.framesDecoded).toBe(1);
    receiver.reset();
    expect(receiver.stats).toEqual({
      framesSeen: 0,
      framesDecoded: 0,
      framesFailed: 0,
      bufferedSamples: 0,
    });
  });
});
