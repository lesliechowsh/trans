import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CODED_BYTES,
  PHY_CAPACITY,
  RS_BLOCK_BYTES,
  RS_BLOCKS,
  RS_CODED_BYTES,
  RS_CORRECTABLE_BYTES,
  RS_DATA_BYTES,
  RS_EC_BYTES,
  bitsToBytes,
  bytesToBits,
  deinterleave,
  interleave,
  rsDecode,
  rsEncode,
} from "../../../src/core/fec";
import { makePrng } from "../../../src/core/channel";
import { makePayload, padToCapacity } from "../modem/helpers";

function sortedCopy(bytes: Uint8Array): number[] {
  return Array.from(bytes).sort((a, b) => a - b);
}

/** Positions 0..254 shuffled deterministically. */
function shuffledPositions(seed: number): number[] {
  const prng = makePrng(seed);
  const idx = Array.from({ length: RS_BLOCK_BYTES }, (_, i) => i);
  for (let i = RS_BLOCK_BYTES - 1; i > 0; i--) {
    const j = Math.floor(prng() * (i + 1));
    const tmp = idx[i]!;
    idx[i] = idx[j]!;
    idx[j] = tmp;
  }
  return idx;
}

function corruptPerBlock(
  coded: Uint8Array,
  errorsPerBlock: number,
  seed: number,
): Uint8Array {
  const out = Uint8Array.from(coded);
  for (let b = 0; b < RS_BLOCKS; b++) {
    const order = shuffledPositions(seed + b * 101);
    for (let e = 0; e < errorsPerBlock; e++) {
      const pos = b * RS_BLOCK_BYTES + order[e]!;
      out[pos] = out[pos]! ^ 0xff; // always a different byte value
    }
  }
  return out;
}

describe("FEC geometry", () => {
  it("matches the contract's RS layout", () => {
    expect(PHY_CAPACITY).toBe(1337);
    expect(RS_BLOCKS).toBe(7);
    expect(RS_DATA_BYTES).toBe(191);
    expect(RS_EC_BYTES).toBe(64);
    expect(RS_BLOCK_BYTES).toBe(255);
    expect(RS_CODED_BYTES).toBe(1785);
    expect(CODED_BYTES).toBe(1792);
    expect(RS_CORRECTABLE_BYTES).toBe(32);
  });
});

describe("Reed–Solomon", () => {
  it("round-trips payloads of every boundary size", () => {
    for (const size of [0, 1, 190, 191, 192, 600, 1336, 1337]) {
      const payload = makePayload(100 + size, size);
      const coded = rsEncode(payload);
      expect(coded.length).toBe(RS_CODED_BYTES);
      const decoded = rsDecode(coded);
      expect(decoded.length).toBe(PHY_CAPACITY);
      expect(decoded).toEqual(padToCapacity(payload));
    }
  });

  it("corrects exactly 32 byte errors in every block", () => {
    const payload = makePayload(7);
    const coded = rsEncode(payload);
    const damaged = corruptPerBlock(coded, 32, 4242);
    // Sanity: the damage really is present.
    let differences = 0;
    for (let i = 0; i < RS_CODED_BYTES; i++) {
      if (damaged[i] !== coded[i]) differences++;
    }
    expect(differences).toBe(RS_BLOCKS * 32);
    expect(rsDecode(damaged)).toEqual(payload);
  });

  it("throws when any block exceeds 32 byte errors", () => {
    const payload = makePayload(11);
    const coded = rsEncode(payload);
    const damaged = corruptPerBlock(coded, 33, 99);
    expect(() => rsDecode(damaged)).toThrow();
  });

  it("rejects an oversized payload and a wrongly sized codeword", () => {
    expect(() => rsEncode(new Uint8Array(PHY_CAPACITY + 1))).toThrow(RangeError);
    expect(() => rsDecode(new Uint8Array(RS_CODED_BYTES - 1))).toThrow(RangeError);
    expect(() => rsDecode(new Uint8Array(CODED_BYTES))).toThrow(RangeError);
  });

  it("round-trips arbitrary payload lengths (fast-check)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: PHY_CAPACITY }), (payload) => {
        const decoded = rsDecode(rsEncode(payload));
        return (
          decoded.length === PHY_CAPACITY &&
          decoded.every((v, i) => v === (payload[i] ?? 0))
        );
      }),
      { numRuns: 25 },
    );
  });
});

describe("interleaver", () => {
  it("is a deterministic bijection", () => {
    const bytes = makePayload(31, CODED_BYTES);
    const first = interleave(bytes);
    const second = interleave(bytes);
    expect(first).toEqual(second);
    expect(first).not.toEqual(bytes);
    expect(sortedCopy(first)).toEqual(sortedCopy(bytes));

    const restored = deinterleave(first);
    expect(restored).toEqual(bytes);
  });

  it("round-trips arbitrary blocks (fast-check)", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: CODED_BYTES, maxLength: CODED_BYTES }),
        (bytes) => deinterleave(interleave(bytes)).every((v, i) => v === bytes[i]),
      ),
      { numRuns: 15 },
    );
  });

  it("validates its input length", () => {
    expect(() => interleave(new Uint8Array(CODED_BYTES - 1))).toThrow(RangeError);
    expect(() => deinterleave(new Uint8Array(CODED_BYTES + 1))).toThrow(RangeError);
  });
});

describe("bit packing", () => {
  it("expands bytes most-significant bit first", () => {
    expect(Array.from(bytesToBits(Uint8Array.of(0b1000_0001, 0b0000_0010)))).toEqual([
      1, 0, 0, 0, 0, 0, 0, 1,
      0, 0, 0, 0, 0, 0, 1, 0,
    ]);
  });

  it("round-trips arbitrary bytes (fast-check)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 256 }), (bytes) => {
        const restored = bitsToBytes(bytesToBits(bytes));
        return restored.length === bytes.length && restored.every((v, i) => v === bytes[i]);
      }),
      { numRuns: 25 },
    );
  });

  it("rejects a bit count that is not a whole number of bytes", () => {
    expect(() => bitsToBytes(new Uint8Array(7))).toThrow(RangeError);
  });
});
