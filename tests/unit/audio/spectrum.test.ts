import { describe, expect, it } from "vitest";
import { buildCalibrationPulse } from "../../../src/audio/player";
import {
  analyzeUltrasonicSpectrum,
  diagnoseUltrasonicHardware,
  type UltrasonicSpectrumSnapshot,
} from "../../../src/audio/spectrum";
import { measureAudibleLeakageDb, measureBoundaryDiscontinuity } from "../../../src/core/acoustic";

function makeFlatSpectrum(
  sampleRate: number,
  voiceDb: number,
  ultrasonicDb: number,
  peakHz?: number,
  peakDb?: number,
): Float32Array {
  const fftSize = 4096;
  const bins = new Float32Array(fftSize / 2).fill(-95);
  const binHz = sampleRate / fftSize;
  for (let b = 0; b < bins.length; b++) {
    const f = b * binHz;
    if (f >= 300 && f <= 3400) bins[b] = voiceDb;
    if (f >= 18_000 && f <= 22_000) bins[b] = ultrasonicDb;
  }
  if (peakHz !== undefined && peakDb !== undefined) {
    const idx = Math.round(peakHz / binHz);
    if (idx >= 0 && idx < bins.length) bins[idx] = peakDb;
  }
  return bins;
}

describe("audio/spectrum & calibration pulse", () => {
  it("extracts 18–22 kHz spectrum, peak frequency, noise floor and SNR accurately", () => {
    const sr = 48_000;
    const freqData = makeFlatSpectrum(sr, -65, -88, 19_200, -52);
    const snap = analyzeUltrasonicSpectrum(freqData, sr);

    expect(snap.binsDb.length).toBeGreaterThan(300);
    expect(snap.freqsHz.length).toBe(snap.binsDb.length);
    expect(snap.peakFreqHz).toBeCloseTo(19_200, -1);
    expect(snap.peakDb).toBe(-52);
    expect(snap.noiseFloorDb).toBe(-88);
    expect(snap.snrDb).toBeCloseTo(36, 4);
    expect(snap.voiceBandAvgDb).toBeCloseTo(-65, 4);
  });

  it("handles empty / invalid frequency arrays safely", () => {
    const empty = analyzeUltrasonicSpectrum(new Float32Array(0), 48_000);
    expect(empty.binsDb.length).toBe(0);
    expect(empty.snrDb).toBe(0);

    const badSr = analyzeUltrasonicSpectrum(new Float32Array(2048), 0);
    expect(badSr.binsDb.length).toBe(0);

    // Non-finite -Infinity values (from WebAudio silence) clamp safely to -140 dBFS
    const infBins = new Float32Array(2048).fill(Number.NEGATIVE_INFINITY);
    const snap = analyzeUltrasonicSpectrum(infBins, 48_000);
    expect(snap.noiseFloorDb).toBe(-140);
    expect(snap.peakDb).toBe(-140);
  });

  it("diagnoses healthy, low-sample-rate, silent-mic, and OS high-freq-filtered hardware states", () => {
    const sr = 48_000;

    // 1. Low sample rate (< 44.1 kHz)
    const lowSr = diagnoseUltrasonicHardware([], 32_000);
    expect(lowSr.status).toBe("low-sample-rate");
    expect(lowSr.suggestOptical).toBe(true);

    // 2. No snapshots yet -> silent-mic
    const noSnaps = diagnoseUltrasonicHardware([], sr);
    expect(noSnaps.status).toBe("silent-mic");

    // 3. Dead / muted mic
    const deadSnap = analyzeUltrasonicSpectrum(makeFlatSpectrum(sr, -130, -135), sr);
    const deadDiag = diagnoseUltrasonicHardware([deadSnap, deadSnap], sr);
    expect(deadDiag.status).toBe("silent-mic");
    expect(deadDiag.suggestOptical).toBe(false);

    // 4. iOS Safari VPIO / macOS Voice Isolation signature: voice alive (-58 dB), >18 kHz flatlined (-122 dB)
    const filteredSnap = analyzeUltrasonicSpectrum(makeFlatSpectrum(sr, -58, -122), sr);
    const filteredDiag = diagnoseUltrasonicHardware([filteredSnap, filteredSnap], sr);
    expect(filteredDiag.status).toBe("high-freq-filtered");
    expect(filteredDiag.suggestOptical).toBe(true);

    // 5. Healthy ultrasonic mic
    const okSnaps: UltrasonicSpectrumSnapshot[] = [
      analyzeUltrasonicSpectrum(makeFlatSpectrum(sr, -68, -86, 19_100, -70), sr),
      analyzeUltrasonicSpectrum(makeFlatSpectrum(sr, -66, -85, 19_100, -68), sr),
    ];
    const okDiag = diagnoseUltrasonicHardware(okSnaps, sr);
    expect(okDiag.status).toBe("ok");
    expect(okDiag.suggestOptical).toBe(false);
    expect(okDiag.snrDb).toBeGreaterThan(10);
  });

  it("builds a click-free ultrasonic calibration pulse with zero audible leakage", () => {
    const pulse = buildCalibrationPulse(19_000, 48_000, 0.5, 0.15);
    expect(pulse.length).toBe(24_000);

    const leakage = measureAudibleLeakageDb(pulse, 48_000, 17_500, 18_000, 21_000);
    expect(leakage.leakageDbc).toBeLessThanOrEqual(-75);

    const boundary = measureBoundaryDiscontinuity(pulse, 48_000);
    expect(boundary.onsetJump).toBeLessThan(1e-3);
    expect(boundary.offsetJump).toBeLessThan(1e-3);
    expect(boundary.edgeEnvelopeRatio).toBeLessThan(0.05);
  });
});
