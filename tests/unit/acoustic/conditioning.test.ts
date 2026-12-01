import { describe, expect, it } from "vitest";
import {
  DEFAULT_LINEAR_CEILING,
  DEFAULT_RX_PEAK_CEILING,
  UltrasonicRxFilter,
  applyBurstEnvelope,
  applyUltrasonicHighPass,
  conditionUltrasonicTx,
  measureAudibleLeakageDb,
  measureBoundaryDiscontinuity,
} from "../../../src/core/acoustic/conditioning";

function makeSine(freqHz: number, sampleRate: number, samples: number, amp = 0.2): Float32Array {
  const out = new Float32Array(samples);
  const w = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < samples; i++) {
    out[i] = amp * Math.sin(w * i);
  }
  return out;
}

describe("acoustic/conditioning", () => {
  it("applies Hann fade to actual non-zero burst edges even with leading/trailing silence", () => {
    const sr = 48_000;
    const lead = 1_000;
    const body = 4_800; // 100 ms
    const trail = 1_000;
    const pcm = new Float32Array(lead + body + trail);
    pcm.set(makeSine(19_200, sr, body, 0.25), lead);

    const before = measureBoundaryDiscontinuity(pcm, sr);
    expect(before.firstActiveIndex).toBeGreaterThanOrEqual(lead);
    expect(before.edgeEnvelopeRatio).toBeGreaterThan(0.5);

    const faded = applyBurstEnvelope(pcm, sr, 20);
    // Leading and trailing silence stays zero
    for (let i = 0; i < lead; i++) expect(faded[i]).toBe(0);
    for (let i = lead + body; i < faded.length; i++) expect(faded[i]).toBe(0);
    // Mid-burst amplitude preserved (19.2 kHz @ 48 kHz has discrete peak 0.25 * sin(0.4π) ≈ 0.2378)
    let midPeak = 0;
    for (let i = lead + 1500; i < lead + body - 1500; i++) {
      midPeak = Math.max(midPeak, Math.abs(faded[i]!));
    }
    expect(midPeak).toBeGreaterThan(0.23);

    const after = measureBoundaryDiscontinuity(faded, sr);
    expect(after.onsetJump).toBeLessThan(0.002);
    expect(after.offsetJump).toBeLessThan(0.002);
    expect(after.edgeEnvelopeRatio).toBeLessThan(0.05);
  });

  it("handles edge cases in applyBurstEnvelope cleanly", () => {
    expect(applyBurstEnvelope(new Float32Array(0), 48_000).length).toBe(0);
    const tone = makeSine(19_000, 48_000, 100, 0.2);
    expect(applyBurstEnvelope(tone, 0, 20)).toEqual(tone);
    expect(applyBurstEnvelope(tone, 48_000, 0)).toEqual(tone);

    // Pure silence buffer
    const silent = new Float32Array(512);
    expect(applyBurstEnvelope(silent, 48_000, 20)).toEqual(silent);

    // Very short 2-sample active burst (fadeSamples <= 1)
    const tiny = new Float32Array([0, 0.2, -0.2, 0]);
    expect(applyBurstEnvelope(tiny, 48_000, 20)).toEqual(tiny);
  });

  it("high-pass filters audible components while preserving ultrasonic carriers and linear ceiling", () => {
    const sr = 48_000;
    const n = 24_000; // 0.5 s
    const ultrasonic = makeSine(19_300, sr, n, 0.2);
    const audible = makeSine(2_000, sr, n, 0.4);
    const mixed = new Float32Array(n);
    for (let i = 0; i < n; i++) mixed[i] = ultrasonic[i]! + audible[i]!;

    const rawReport = measureAudibleLeakageDb(mixed, sr, 17_500, 18_000, 21_000);
    expect(rawReport.leakageDbc).toBeGreaterThan(0);
    expect(rawReport.peakAudibleFreqHz).toBeCloseTo(2_000, -2);

    const filtered = applyUltrasonicHighPass(mixed, sr, 18_400, DEFAULT_LINEAR_CEILING);
    const postReport = measureAudibleLeakageDb(filtered, sr, 17_500, 18_000, 21_000);
    expect(postReport.leakageDbc).toBeLessThan(-70);

    // Hot signal exceeding ceiling is linearly scaled down to <= ceiling
    const hot = makeSine(19_500, sr, 8_192, 0.95);
    const limited = applyUltrasonicHighPass(hot, sr, 18_400, 0.25);
    let peak = 0;
    for (let i = 0; i < limited.length; i++) peak = Math.max(peak, Math.abs(limited[i]!));
    expect(peak).toBeLessThanOrEqual(0.2501);
    expect(peak).toBeGreaterThan(0.24);

    // Ceiling disabled (<= 0) preserves amplitude above 0.35
    const unlimited = applyUltrasonicHighPass(hot, sr, 18_400, 0);
    let unlimPeak = 0;
    for (let i = 0; i < unlimited.length; i++) unlimPeak = Math.max(unlimPeak, Math.abs(unlimited[i]!));
    expect(unlimPeak).toBeGreaterThan(0.7);
  });

  it("handles edge cases in high-pass, conditioning, leakage & boundary analysis", () => {
    expect(applyUltrasonicHighPass(new Float32Array(0), 48_000, 18_400).length).toBe(0);
    const sample = new Float32Array([0.1, -0.1, 0.1]);
    expect(applyUltrasonicHighPass(sample, 0, 18_400)).toEqual(sample);

    const emptyReport = measureAudibleLeakageDb(new Float32Array(0), 48_000);
    expect(emptyReport.leakageDbc).toBe(-Infinity);
    expect(emptyReport.peakAudibleFreqHz).toBe(0);

    const zeroReport = measureAudibleLeakageDb(new Float32Array(1024), 48_000);
    expect(zeroReport.leakageDbc).toBe(-Infinity);

    // Short (< 4096) ultrasonic burst exercises single-frame zero-padded PSD path
    const shortTone = conditionUltrasonicTx(makeSine(19_400, 48_000, 2048, 0.2), 48_000, 18_400);
    const shortReport = measureAudibleLeakageDb(shortTone, 48_000, 17_500, 18_000, 21_000);
    expect(shortReport.inBandPowerDb).toBeGreaterThan(-40);
    expect(shortReport.leakageDbc).toBeLessThan(-65);

    // Boundary check on silent buffer
    const silentBoundary = measureBoundaryDiscontinuity(new Float32Array(256), 48_000);
    expect(silentBoundary.firstActiveIndex).toBe(-1);
    expect(silentBoundary.onsetJump).toBe(0);
    expect(silentBoundary.edgeEnvelopeRatio).toBe(0);
  });

  it("streams stateful 17.5 kHz Butterworth HPF + soft RMS AGC in UltrasonicRxFilter without boosting silence", () => {
    expect(() => new UltrasonicRxFilter({ sampleRate: 0 })).toThrow(RangeError);
    expect(() => new UltrasonicRxFilter({ sampleRate: Number.NaN })).toThrow(RangeError);

    const sr = 48_000;
    const filter = new UltrasonicRxFilter({ sampleRate: sr });
    expect(filter.process(new Float32Array(0)).length).toBe(0);

    // Dead silence must NOT be amplified
    const tinyNoise = new Float32Array(4096).fill(1e-6);
    const silentOut = filter.process(tinyNoise);
    let silentPeak = 0;
    for (let i = 0; i < silentOut.length; i++) silentPeak = Math.max(silentPeak, Math.abs(silentOut[i]!));
    expect(silentPeak).toBeLessThan(1e-4);

    // Heavy 300 Hz + 2 kHz computer fan rumble (0.5 amp) mixed with weak 19 kHz ultrasonic tone (0.006 amp)
    const totalSamples = 4096 * 4;
    const fan = new Float32Array(totalSamples);
    const tone = makeSine(19_000, sr, totalSamples, 0.006);
    const mixed = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      fan[i] = 0.35 * Math.sin((2 * Math.PI * 240 * i) / sr) + 0.25 * Math.sin((2 * Math.PI * 1_800 * i) / sr);
      mixed[i] = fan[i]! + tone[i]!;
    }

    // Stream chunk-by-chunk to exercise stateful biquad carry-over and multi-chunk AGC smoothing
    const filtered = new Float32Array(totalSamples);
    for (let off = 0; off < totalSamples; off += 4096) {
      filtered.set(filter.process(mixed.subarray(off, off + 4096)), off);
    }

    // Check steady-state tail (chunks 2..3): fan noise crushed (>45 dB attenuation), ultrasonic tone boosted cleanly
    const tail = filtered.subarray(4096 * 2);
    const report = measureAudibleLeakageDb(tail, sr, 17_000, 18_000, 21_000);
    expect(report.leakageDbc).toBeLessThan(-45);

    let peak = 0;
    for (let i = 0; i < tail.length; i++) peak = Math.max(peak, Math.abs(tail[i]!));
    expect(peak).toBeGreaterThan(0.05);
    expect(peak).toBeLessThanOrEqual(DEFAULT_RX_PEAK_CEILING + 1e-4);

    // Peak ceiling strictly enforced on a loud ultrasonic spike
    filter.reset();
    const loud = makeSine(19_200, sr, 4096, 1.2);
    const capped = filter.process(loud);
    let cappedPeak = 0;
    for (let i = 0; i < capped.length; i++) cappedPeak = Math.max(cappedPeak, Math.abs(capped[i]!));
    expect(cappedPeak).toBeLessThanOrEqual(DEFAULT_RX_PEAK_CEILING + 1e-4);
  });
});
