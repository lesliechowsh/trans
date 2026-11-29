import { describe, expect, it } from "vitest";
import { decodeFrames, encodeFrame } from "../../../src/core/modem";
import { gaussian, impair, makePrng, type ChannelOptions } from "../../../src/core/channel";
import { makePayload } from "./helpers";

interface Scenario {
  name: string;
  opts: ChannelOptions;
  /** Leading offset in samples, with faint noise before the frame. */
  leadingOffset?: number;
}

/**
 * Acoustic impairments from the contract. All run at 15 dB in-band SNR (the
 * realistic operating point) and must decode the full 1337-byte slot exactly.
 * "combined" also exercises everything at once.
 */
const SCENARIOS: Scenario[] = [
  { name: "amplitude 0.1", opts: { gain: 0.1, snrDb: 15 } },
  { name: "leading offset 1234", opts: { snrDb: 15 }, leadingOffset: 1234 },
  { name: "resample +100 ppm", opts: { resampleRatio: 1 + 100e-6, snrDb: 15 } },
  { name: "resample −100 ppm", opts: { resampleRatio: 1 - 100e-6, snrDb: 15 } },
  { name: "bandpass 15–20 kHz", opts: { bandpass: [15_000, 20_000], snrDb: 15 } },
  {
    name: "echo 15 ms @ 0.25",
    opts: { echoes: [{ delayMs: 15, gain: 0.25 }], snrDb: 15 },
  },
  { name: "clipping at 0.6", opts: { clip: 0.6, snrDb: 15 } },
  {
    name: "combined",
    opts: {
      gain: 0.85,
      resampleRatio: 1 + 100e-6,
      bandpass: [15_000, 20_000],
      echoes: [{ delayMs: 15, gain: 0.25 }],
      snrDb: 15,
    },
    leadingOffset: 1234,
  },
];

const SEEDS = [1, 2, 3];

describe("acoustic impairments", () => {
  for (const scenario of SCENARIOS) {
    it(`survives ${scenario.name}`, () => {
      for (const seed of SEEDS) {
        const payload = makePayload(9000 + seed);
        let pcm = impair(encodeFrame(payload), { ...scenario.opts, seed });

        if (scenario.leadingOffset !== undefined) {
          const lead = scenario.leadingOffset;
          const prng = makePrng(seed + 500);
          const padded = new Float32Array(lead + pcm.length);
          for (let i = 0; i < lead; i++) padded[i] = gaussian(prng) * 0.002;
          padded.set(pcm, lead);
          pcm = padded;
        }

        const decoded = decodeFrames(pcm);
        expect(decoded.length, `${scenario.name} seed ${seed}`).toBe(1);
        expect(decoded[0], `${scenario.name} seed ${seed}`).toEqual(payload);
      }
    }, 60_000);
  }

  it("survives a causal 18 kHz speaker + 18 kHz mic rolloff", () => {
    for (const seed of SEEDS) {
      const payload = makePayload(9100 + seed);
      const speaker = impair(encodeFrame(payload), {
        lowpass: { hz: 18_000, order: 4 },
        seed,
      });
      // A real room adds both devices' response and low-level noise.
      const pcm = impair(speaker, { lowpass: { hz: 18_000, order: 4 }, snrDb: 15, seed });
      const decoded = decodeFrames(pcm);
      expect(decoded.length, `18k rolloff seed ${seed}`).toBe(1);
      expect(decoded[0]).toEqual(payload);
    }
  }, 60_000);

  it("survives 18k rolloff + 15 ms echo + 100 ppm together", () => {
    for (const seed of SEEDS) {
      const payload = makePayload(9200 + seed);
      const pcm = impair(encodeFrame(payload), {
        lowpass: { hz: 18_000, order: 4 },
        echoes: [{ delayMs: 15, gain: 0.25 }],
        resampleRatio: 1 + 100e-6,
        snrDb: 15,
        seed,
      });
      const decoded = decodeFrames(pcm);
      expect(decoded.length, `combined hardware seed ${seed}`).toBe(1);
      expect(decoded[0]).toEqual(payload);
    }
  }, 60_000);
});
