import { describe, expect, it } from "vitest";
import {
  BIN_FIRST,
  BIN_LAST,
  BINS_COUNT,
  BYTES_PER_SYMBOL,
  CHIRP_SAMPLES,
  CODED_BYTES,
  DATA_OFFSET,
  DATA_POSITIONS,
  DATA_SYMBOLS,
  FRAME_SAMPLES,
  N_FFT,
  PHY_BANDS,
  PILOT_POSITIONS,
  SILENCE_POST,
  SILENCE_PRE,
  SYM,
  TRAIN_OFFSET,
  TRAINING_SYMBOLS,
  FADE_SAMPLES,
  PEAK_AMPLITUDE,
} from "../../../src/core/modem/constants";
import { gaussian } from "../../../src/core/channel";
import { mulberry32 } from "../../../src/core/modem/prng";

/**
 * The PHY constants carry runtime assertions precisely so that a bad edit
 * cannot reach the air quietly. Exercise the derived values and the PRNG so the
 * per-file coverage gate reflects reality instead of masking dead branches.
 */
describe("PHY constants", () => {
  it("matches the contract arithmetic exactly", () => {
    expect(N_FFT).toBe(2048);
    expect(SYM).toBe(3072);
    expect(BINS_COUNT).toBe(129);
    expect(BYTES_PER_SYMBOL).toBe(28);
    expect(DATA_SYMBOLS).toBe(64);
    expect(CODED_BYTES).toBe(DATA_SYMBOLS * BYTES_PER_SYMBOL);
    expect(FRAME_SAMPLES).toBe(206_352);
    expect(TRAIN_OFFSET).toBe(2640);
    expect(DATA_OFFSET).toBe(8784);
    expect(CHIRP_SAMPLES).toBe(2400);
    expect(SILENCE_PRE).toBe(480);
    expect(SILENCE_POST).toBe(480);
    expect(TRAINING_SYMBOLS).toBe(2);
    expect(PEAK_AMPLITUDE).toBe(0.95);
    expect(FADE_SAMPLES).toBe(240);
  });

  it("keeps both bands the same width and the pilots/data split intact", () => {
    for (const band of Object.values(PHY_BANDS)) {
      expect(band.binLast - band.binFirst + 1).toBe(BINS_COUNT);
    }
    expect(PHY_BANDS.standard.binFirst).toBe(BIN_FIRST);
    expect(PHY_BANDS.standard.binLast).toBe(BIN_LAST);
    expect(PILOT_POSITIONS.length).toBe(17);
    expect(DATA_POSITIONS.length).toBe(112);
    for (const position of PILOT_POSITIONS) expect(position % 8).toBe(0);
    for (const position of DATA_POSITIONS) expect(position % 8).not.toBe(0);
  });
});

describe("PRNG helpers", () => {
  it("is deterministic for a given seed and stays in [0, 1)", () => {
    const a = mulberry32(1234);
    const b = mulberry32(1234);
    for (let i = 0; i < 64; i++) {
      const value = a();
      expect(value).toBe(b());
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it("produces different streams for different seeds", () => {
    expect(mulberry32(1)()).not.toBe(mulberry32(2)());
  });

  it("draws standard normal samples", () => {
    const prng = mulberry32(99);
    let sum = 0;
    let sumSq = 0;
    const n = 20_000;
    for (let i = 0; i < n; i++) {
      const value = gaussian(prng);
      expect(Number.isFinite(value)).toBe(true);
      sum += value;
      sumSq += value * value;
    }
    expect(Math.abs(sum / n)).toBeLessThan(0.05);
    expect(Math.abs(sumSq / n - 1)).toBeLessThan(0.05);
  });

  it("clamps a degenerate uniform sample instead of returning -Infinity", () => {
    const values = [0, 0.5];
    const value = gaussian(() => values.shift() ?? 0.5);
    expect(Number.isFinite(value)).toBe(true);
  });
});
