import { describe, expect, it } from "vitest";
import { impair, inBandPower, makePrng, gaussian } from "../../../src/core/channel/index";

const FS = 48_000;

function sine(freq: number, amp: number, n: number, phase = 0): Float32Array {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / FS + phase);
  return out;
}

describe("PRNG", () => {
  it("is deterministic and uniform-ish", () => {
    const a = makePrng(42);
    const b = makePrng(42);
    const xs = Array.from({ length: 10_000 }, () => a());
    const ys = Array.from({ length: 10_000 }, () => b());
    expect(xs).toEqual(ys);
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    expect(mean).toBeGreaterThan(0.47);
    expect(mean).toBeLessThan(0.53);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThan(1);
  });

  it("gaussian has ~0 mean and ~1 variance", () => {
    const p = makePrng(7);
    const xs = Array.from({ length: 20_000 }, () => gaussian(p));
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    const variance = xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length;
    expect(Math.abs(mean)).toBeLessThan(0.05);
    expect(Math.abs(variance - 1)).toBeLessThan(0.08);
  });
});

describe("inBandPower", () => {
  it("calibrates a bin-aligned sine to A^2/2", () => {
    const n = 48_000;
    const m = 131_072;
    const k = 46_421; // ~17 kHz (inside the modem's 16–19 kHz band)
    const f = (k * FS) / m;
    const amp = 0.5;
    const x = sine(f, amp, n);
    const p = inBandPower(x);
    expect(p).toBeGreaterThan((amp * amp) / 2 - 5e-4);
    expect(p).toBeLessThan((amp * amp) / 2 + 5e-4);
  });

  it("ignores out-of-band tones", () => {
    const x = sine(1000, 0.9, 48_000);
    expect(inBandPower(x)).toBeLessThan(0.002);
  });

  it("handles degenerate lengths without throwing or emitting NaN", () => {
    expect(inBandPower(new Float32Array(1))).toBe(0);
    const empty = new Float32Array(0);
    for (const opts of [
      { resampleRatio: 1.0001 },
      { bandpass: [16_000, 19_000] as [number, number] },
      { snrDb: 10 },
    ]) {
      const out = impair(empty, opts);
      expect(out.length).toBe(0);
    }
  });
});

describe("impair", () => {
  it("is deterministic for the same seed", () => {
    const x = sine(4000, 0.3, 8000);
    const a = impair(x, { snrDb: 10, seed: 99, resampleRatio: 1.0001 });
    const b = impair(x, { snrDb: 10, seed: 99, resampleRatio: 1.0001 });
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("produces the requested in-band SNR", () => {
    const x = sine(17_500, 0.5, 96_000);
    const clean = impair(x, { gain: 1 });
    const noisy = impair(x, { snrDb: 10, seed: 4 });
    const noise = new Float32Array(noisy.length);
    for (let i = 0; i < noisy.length; i++) noise[i] = noisy[i]! - clean[i]!;
    const snr = 10 * Math.log10(inBandPower(clean) / inBandPower(noise));
    expect(snr).toBeGreaterThan(8.5);
    expect(snr).toBeLessThan(11.5);
  });

  it("resamples with the requested ratio", () => {
    const x = sine(4000, 0.5, 1000);
    const y = impair(x, { resampleRatio: 1.001 });
    expect(y.length).toBe(1001);
  });

  it("bandpass removes out-of-band energy", () => {
    const x = sine(1000, 0.8, 48_000);
    const y = impair(x, { bandpass: [16_000, 19_000] });
    expect(inBandPower(y)).toBeLessThan(0.01);
    const z = sine(17_500, 0.8, 48_000);
    const w = impair(z, { bandpass: [16_000, 19_000] });
    const ratio = inBandPower(w) / inBandPower(z);
    expect(ratio).toBeGreaterThan(0.9);
    expect(ratio).toBeLessThan(1.1);
  });

  it("clips", () => {
    const x = sine(4000, 0.9, 4800);
    const y = impair(x, { gain: 3, clip: 0.5 });
    expect(Math.max(...y)).toBeLessThanOrEqual(0.5 + 1e-6);
  });
});
