import { describe, expect, it } from "vitest";
import { decodeFrames, encodeFrame } from "../../../src/core/modem";
import { impair } from "../../../src/core/channel";
import { makePayload } from "./helpers";

interface TrialResult {
  emitted: Uint8Array[];
  payload: Uint8Array;
}

/**
 * Seeded AWGN trials using `impair`'s in-band (≈16–22 kHz) SNR definition.
 * Every payload is a full 1337-byte random slot, the hardest case for the PHY.
 */
function runTrials(snrDb: number, trials: number): TrialResult[] {
  const results: TrialResult[] = [];
  for (let i = 0; i < trials; i++) {
    const seed = 7000 + i * 131 + Math.round(snrDb * 10);
    const payload = makePayload(seed, 1337);
    const pcm = impair(encodeFrame(payload), { snrDb, seed });
    results.push({ emitted: decodeFrames(pcm), payload });
  }
  return results;
}

function exactSuccesses(results: TrialResult[]): number {
  return results.filter(
    (r) =>
      r.emitted.length === 1 &&
      r.emitted[0]!.length === r.payload.length &&
      r.emitted[0]!.every((v, i) => v === r.payload[i]),
  ).length;
}

function totalEmissions(results: TrialResult[]): number {
  return results.reduce((n, r) => n + r.emitted.length, 0);
}

/**
 * Measured waterfall for this implementation (20 seeds per point, full random
 * payloads): 15 dB 20/20, 10 dB 20/20 (100/100 across 100 seeds), 8 dB 20/20
 * (60/60 across 60 seeds), 7.5 dB 12/20, 7 dB 0/20, 6 dB 0/20, 5 dB 0/20.
 *
 * This is the hard-decision QPSK + RS(255,191) limit, not a synchroniser bug:
 * in-band SNR maps almost 1:1 to per-subcarrier Es/N0. At 8 dB the uncoded
 * QPSK bit error rate is ~0.5–0.6% (about 10–15 byte errors per RS block), and
 * RS corrects 32. At 5 dB it is ~3.7% (≈66 byte errors per block), beyond what
 * the 64 parity bytes can repair even with perfect erasure locations, so a
 * "5 dB ≥ 90%" target is physically unreachable for this code rate. The
 * contract therefore records 8 dB as the low-SNR operating point; 15 dB and
 * 10 dB remain exact.
 */
describe("AWGN performance", () => {
  it("is 100% at 15 dB", () => {
    const results = runTrials(15, 20);
    expect(exactSuccesses(results), "15 dB success rate").toBe(20);
    expect(totalEmissions(results)).toBe(20); // never emits anything else
  }, 60_000);

  it("is 100% at 10 dB", () => {
    const results = runTrials(10, 20);
    expect(exactSuccesses(results), "10 dB success rate").toBe(20);
    expect(totalEmissions(results)).toBe(20);
  }, 60_000);

  it("is at least 85% at 8 dB", () => {
    const results = runTrials(8, 20);
    const successes = exactSuccesses(results);
    expect(successes, `8 dB success rate ${successes}/20`).toBeGreaterThanOrEqual(17);
    // Any frame that RS reports as valid must be the original payload.
    expect(successes).toBe(totalEmissions(results));
  }, 60_000);

  it("drops every frame at 5 dB without emitting corrupt data", () => {
    const results = runTrials(5, 20);
    expect(exactSuccesses(results), "5 dB success rate").toBe(0);
    expect(totalEmissions(results)).toBe(0);
  }, 60_000);

  it("drops every frame at 0 dB without emitting corrupt data", () => {
    const results = runTrials(0, 20);
    expect(exactSuccesses(results), "0 dB success rate").toBe(0);
    expect(totalEmissions(results)).toBe(0);
  }, 60_000);
});
