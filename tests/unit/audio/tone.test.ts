import { describe, expect, it } from "vitest";
import { CHECK_TONE_PEAK, buildCheckTone } from "../../../src/audio/tone";

function tonePower(samples: Float32Array, freq: number, rate: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i++) {
    const phase = (2 * Math.PI * freq * i) / rate;
    re += samples[i]! * Math.cos(phase);
    im += samples[i]! * Math.sin(phase);
  }
  return (re * re + im * im) / (samples.length * samples.length);
}

describe("audible check tone", () => {
  it("is a short, low-frequency, click-free tone", () => {
    const rate = 48_000;
    const tone = buildCheckTone(rate);
    expect(tone.length / rate).toBeGreaterThan(0.5);
    expect(tone.length / rate).toBeLessThan(0.9);

    let peak = 0;
    for (const sample of tone) peak = Math.max(peak, Math.abs(sample));
    expect(peak).toBeLessThanOrEqual(CHECK_TONE_PEAK + 1e-6);
    expect(peak).toBeGreaterThan(CHECK_TONE_PEAK * 0.9);

    // Raised-cosine fades: no click at either edge.
    expect(Math.abs(tone[0]!)).toBeLessThan(0.01);
    expect(Math.abs(tone[tone.length - 1]!)).toBeLessThan(0.01);

    const p1k = tonePower(tone, 1000, rate);
    const p15k = tonePower(tone, 1500, rate);
    const pHigh = tonePower(tone, 15_000, rate);
    expect(p1k).toBeGreaterThan(pHigh * 100);
    expect(p15k).toBeGreaterThan(pHigh * 100);
  });

  it("works at a 44.1 kHz context rate", () => {
    const rate = 44_100;
    const tone = buildCheckTone(rate);
    expect(tone.length / rate).toBeGreaterThan(0.5);
    const p1k = tonePower(tone, 1000, rate);
    const pHigh = tonePower(tone, 15_000, rate);
    expect(p1k).toBeGreaterThan(pHigh * 100);
  });
});
