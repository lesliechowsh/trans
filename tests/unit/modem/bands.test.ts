import { describe, expect, it } from "vitest";
import { PHY_BANDS, PacketReceiver, encodeFrame, type BandId } from "../../../src/core/modem";
import { impair } from "../../../src/core/channel";
import { makePayload } from "./helpers";

function decodeAll(samples: Float32Array, band: BandId): Uint8Array[] {
  const out: Uint8Array[] = [];
  const receiver = new PacketReceiver({ band, onPacket: (payload) => out.push(payload) });
  receiver.push(samples);
  return out;
}

describe("band profiles", () => {
  it("has two 3 kHz bands with identical bin counts and no overlap", () => {
    const standard = PHY_BANDS.standard;
    const compat = PHY_BANDS.compat;
    expect(standard.binLast - standard.binFirst).toBe(compat.binLast - compat.binFirst);
    expect(compat.binLast).toBeLessThan(standard.binFirst);
    expect((compat.binFirst * 48_000) / 2048).toBe(12_000);
    expect((compat.binLast * 48_000) / 2048).toBe(15_000);
  });

  for (const band of ["standard", "compat"] as const) {
    it(`round-trips a frame in the ${band} band`, () => {
      const payload = makePayload(7300);
      const decoded = decodeAll(encodeFrame(payload, band), band);
      expect(decoded).toHaveLength(1);
      expect(decoded[0]).toEqual(payload);
    });
  }

  it("compat band survives a 16 kHz device cutoff that kills the standard band", () => {
    const payload = makePayload(7400);
    // A steep 15 kHz cliff approximates the devices that measure as a "16 kHz
    // cutoff": the transition band ends at ~16 kHz, above the compat band.
    const cutoff = { hz: 15_000, order: 8 };
    const compat = impair(encodeFrame(payload, "compat"), {
      lowpass: cutoff,
      snrDb: 15,
      band: [12_000, 15_000],
      seed: 3,
    });
    expect(decodeAll(compat, "compat")).toEqual([payload]);

    // Same device model, standard band: the payload sits entirely above the
    // cutoff and no frame can be recovered.
    const standard = impair(encodeFrame(payload, "standard"), {
      lowpass: cutoff,
      snrDb: 15,
      band: [16_000, 19_000],
      seed: 3,
    });
    expect(decodeAll(standard, "standard")).toHaveLength(0);
  });

  it("does not decode a frame from the other band", () => {
    const payload = makePayload(7500);
    expect(decodeAll(encodeFrame(payload, "compat"), "standard")).toHaveLength(0);
    expect(decodeAll(encodeFrame(payload, "standard"), "compat")).toHaveLength(0);
  });
});
