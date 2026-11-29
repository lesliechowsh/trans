import { describe, expect, it } from "vitest";
import { MODEM, decodeFrames, encodeFrame } from "../../../src/core/modem";
import { concatFrames, makePayload } from "./helpers";

describe("performance", () => {
  it("encodes and decodes 20 frames faster than real time", () => {
    const frames = 20;
    const payload = makePayload(4242);
    const audioMs = frames * MODEM.frameDurationSec * 1000;

    const start = performance.now();
    const pcm = concatFrames(
      Array.from({ length: frames }, () => encodeFrame(payload)),
    );
    const encoded = performance.now();

    const decoded = decodeFrames(pcm);
    const finished = performance.now();

    expect(decoded.length).toBe(frames);
    for (const candidate of decoded) expect(candidate).toEqual(payload);

    const encodeMs = encoded - start;
    const decodeMs = finished - encoded;
    const totalMs = finished - start;
    // Measured locally: ~120 ms encode + ~180 ms decode for 36.2 s of audio.
    // Allow a very generous 0.8× real time for slow CI machines.
    expect(totalMs, `total ${totalMs.toFixed(0)} ms`).toBeLessThan(audioMs * 0.8);
    expect(decodeMs).toBeGreaterThan(0);
    expect(encodeMs).toBeGreaterThan(0);
  }, 60_000);
});
