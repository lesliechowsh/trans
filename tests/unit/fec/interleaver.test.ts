import { describe, expect, it } from "vitest";
import {
  CODED_BYTES,
  RS_BLOCKS,
  RS_BLOCK_BYTES,
  RS_CORRECTABLE_BYTES,
  RS_CODED_BYTES,
  deinterleave,
  interleave,
} from "../../../src/core/fec";

/**
 * Interleaver properties.
 *
 * The interleaver is the only thing standing between a localised burst and an
 * uncorrectable RS block, and nothing used to pin its behaviour down. Two
 * adversaries matter and they pull in opposite directions:
 *
 *   burst  - N consecutive bytes on the air die at once (click, echo tail,
 *            clipped syllable). Errors per block must stay <= 32.
 *   notch  - one subcarrier is attenuated for the whole frame, so the same
 *            byte slot in all 64 symbols dies (64 bytes total). A purely
 *            column-major (row/column) interleaver is *worst case* here: all
 *            64 land in one block, which is why the seeded random permutation
 *            is the right choice for this PHY (28 B/symbol does not divide 7).
 *
 * These tests state the guaranteed limits so a future "optimisation" cannot
 * silently trade one failure mode for the other.
 */

const D = RS_BLOCK_BYTES;
const R = RS_BLOCKS;
const BPS = 28;
const SYMS = 64;

/** Inverse permutation: stream position -> source byte index. */
function inversePermutation(): Int32Array {
  const dest = new Int32Array(CODED_BYTES);
  const probe = new Uint8Array(CODED_BYTES);
  for (let i = 0; i < CODED_BYTES; i++) {
    probe.fill(0);
    probe[i] = 1;
    const out = interleave(probe);
    for (let j = 0; j < CODED_BYTES; j++) {
      if (out[j] === 1) {
        dest[i] = j;
        break;
      }
    }
  }
  const inv = new Int32Array(CODED_BYTES);
  for (let i = 0; i < CODED_BYTES; i++) inv[dest[i]!] = i;
  return inv;
}

const INV = inversePermutation();
const blockOf = (src: number) => Math.floor(src / D);

/** Worst-case errors in a single RS block for B consecutive damaged bytes. */
function worstBurstErrors(burst: number): number {
  let worst = 0;
  for (let start = 0; start + burst <= CODED_BYTES; start++) {
    const counts = new Array(R).fill(0);
    for (let p = start; p < start + burst; p++) {
      const src = INV[p]!;
      if (src < RS_CODED_BYTES) counts[blockOf(src)]++;
    }
    worst = Math.max(worst, ...counts);
  }
  return worst;
}

/** Worst-case errors in a block when one byte slot dies in every symbol. */
function worstNotchErrors(): number {
  let worst = 0;
  for (let slot = 0; slot < BPS; slot++) {
    const counts = new Array(R).fill(0);
    for (let sym = 0; sym < SYMS; sym++) {
      const src = INV[sym * BPS + slot]!;
      if (src < RS_CODED_BYTES) counts[blockOf(src)]++;
    }
    worst = Math.max(worst, ...counts);
  }
  return worst;
}

describe("interleaver", () => {
  it("is an exact bijection", () => {
    const data = new Uint8Array(CODED_BYTES);
    for (let i = 0; i < CODED_BYTES; i++) data[i] = (i * 37 + 11) & 0xff;
    const round = deinterleave(interleave(data));
    expect(round).toEqual(data);
    expect(new Set(INV).size).toBe(CODED_BYTES);
  });

  it("actually permutes: an identity mapping would leave every block intact", () => {
    // The whole point is that the mapping is not the identity. Without this the
    // other two bounds can pass trivially on a no-op interleaver.
    let moved = 0;
    for (let i = 0; i < CODED_BYTES; i++) if (INV[i] !== i) moved++;
    expect(moved / CODED_BYTES).toBeGreaterThan(0.99);
  });

  it("keeps a dead subcarrier spread across every RS block", () => {
    // 64 damaged bytes / 7 blocks ~ 9.1. Identity would put all 64 in one block.
    expect(worstNotchErrors()).toBeLessThanOrEqual(RS_CORRECTABLE_BYTES);
  });

  it("spreads a contiguous burst across blocks", () => {
    // 112 consecutive bytes: a no-op interleaver leaves all 112 in one block,
    // so this fails hard on identity and pins the real spreading behaviour.
    expect(worstBurstErrors(112)).toBeLessThanOrEqual(RS_CORRECTABLE_BYTES);
  });

  it("documents where the burst guarantee runs out", () => {
    // Past ~5 symbols of continuous damage one RS block saturates and the frame
    // is dropped. That is safe: RaptorQ repairs it on a later cycle rather than
    // delivering corrupt bytes.
    expect(worstBurstErrors(168)).toBeGreaterThan(RS_CORRECTABLE_BYTES);
  });
});
