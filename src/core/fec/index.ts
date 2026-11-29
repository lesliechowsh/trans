/**
 * Forward error correction for the SonicDrop PHY.
 *
 * Layout: the 1337-byte protocol payload is split into 7 chunks of 191 bytes.
 * Each chunk is protected by RS(255, 191) over GF(256), producing 64 parity
 * bytes. Sixteen-bit symbols are not used: GF(256) means one byte per symbol,
 * so each block can correct up to 32 byte errors.
 *
 * After coding we have 7 * 255 = 1785 bytes. The PHY carries 1792 bytes per
 * frame, so 7 zero pad bytes are appended. The resulting 1792-byte block is
 * permuted with a fixed seeded Fisher–Yates permutation. This interleaver is
 * what turns a local burst of damage (a notch, a click, a clipped syllable)
 * into isolated byte errors spread over every RS block.
 */
import { GF_DATA_MATRIX_256, RS_Decoder, RS_Encoder } from "reedsolomon.ts";

/** Protocol bytes carried by one PHY frame. */
export const PHY_CAPACITY = 1337;
export const RS_BLOCKS = 7;
export const RS_DATA_BYTES = 191;
export const RS_EC_BYTES = 64;
export const RS_BLOCK_BYTES = 255;
/** 7 * 255. */
export const RS_CODED_BYTES = RS_BLOCKS * RS_BLOCK_BYTES;
/** Interleaver size: 1785 coded bytes + 7 zero pad bytes. */
export const CODED_BYTES = 1792;
/** Bytes that may be corrected per RS block. */
export const RS_CORRECTABLE_BYTES = RS_EC_BYTES >> 1;

/** mulberry32 — tiny deterministic uniform PRNG in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const field = GF_DATA_MATRIX_256();
const encoder = new RS_Encoder(field);
const decoder = new RS_Decoder(field);

/**
 * Reed–Solomon encode. Accepts up to 1337 bytes (zero-padded) and returns the
 * 1785-byte coded stream: 7 contiguous RS(255, 191) blocks.
 */
export function rsEncode(data: Uint8Array): Uint8Array {
  if (data.length > PHY_CAPACITY) {
    throw new RangeError(
      `rsEncode: ${data.length} bytes exceeds PHY capacity ${PHY_CAPACITY}`,
    );
  }
  const out = new Uint8Array(RS_CODED_BYTES);
  const block = new Int32Array(RS_BLOCK_BYTES);
  for (let b = 0; b < RS_BLOCKS; b++) {
    block.fill(0);
    const base = b * RS_DATA_BYTES;
    const end = Math.min(RS_DATA_BYTES, data.length - base);
    for (let i = 0; i < end; i++) block[i] = data[base + i]!;
    encoder.encode(block, RS_EC_BYTES);
    out.set(block, b * RS_BLOCK_BYTES);
  }
  return out;
}

/**
 * Reed–Solomon decode. `coded.length` must be exactly 1785. Corrects up to 32
 * byte errors per block and throws when a block is unrecoverable (the algebraic
 * decoder also throws when the error locator degree exceeds capacity).
 */
export function rsDecode(coded: Uint8Array): Uint8Array {
  if (coded.length !== RS_CODED_BYTES) {
    throw new RangeError(
      `rsDecode: expected ${RS_CODED_BYTES} bytes, got ${coded.length}`,
    );
  }
  const out = new Uint8Array(PHY_CAPACITY);
  const block = new Int32Array(RS_BLOCK_BYTES);
  for (let b = 0; b < RS_BLOCKS; b++) {
    for (let i = 0; i < RS_BLOCK_BYTES; i++) {
      block[i] = coded[b * RS_BLOCK_BYTES + i]!;
    }
    // Throws if more than RS_CORRECTABLE_BYTES byte errors remain.
    decoder.decode(block, RS_EC_BYTES);
    out.set(block.subarray(0, RS_DATA_BYTES), b * RS_DATA_BYTES);
  }
  return out;
}

/**
 * Fixed interleaver permutation. `PERM[i]` is the destination index of source
 * byte `i`. Generated once from a fixed seed with Fisher–Yates, so encoder and
 * decoder agree without any side channel.
 */
const INTERLEAVE_SEED = 0x5d1e2b3c;
const PERM: Uint16Array = (() => {
  const n = CODED_BYTES;
  const perm = new Uint16Array(n);
  for (let i = 0; i < n; i++) perm[i] = i;
  const rnd = mulberry32(INTERLEAVE_SEED);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = perm[i]!;
    perm[i] = perm[j]!;
    perm[j] = tmp;
  }
  return perm;
})();

/** Deterministically permute the 1792-byte coded block. Bijective. */
export function interleave(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== CODED_BYTES) {
    throw new RangeError(
      `interleave: expected ${CODED_BYTES} bytes, got ${bytes.length}`,
    );
  }
  const out = new Uint8Array(CODED_BYTES);
  for (let i = 0; i < CODED_BYTES; i++) out[PERM[i]!] = bytes[i]!;
  return out;
}

/** Exact inverse of {@link interleave}. Bijective. */
export function deinterleave(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== CODED_BYTES) {
    throw new RangeError(
      `deinterleave: expected ${CODED_BYTES} bytes, got ${bytes.length}`,
    );
  }
  const out = new Uint8Array(CODED_BYTES);
  for (let i = 0; i < CODED_BYTES; i++) out[i] = bytes[PERM[i]!]!;
  return out;
}

/** Expand bytes to bits, most-significant bit of each byte first. */
export function bytesToBits(bytes: Uint8Array): Uint8Array {
  const bits = new Uint8Array(bytes.length * 8);
  let o = 0;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i]!;
    bits[o++] = (v >> 7) & 1;
    bits[o++] = (v >> 6) & 1;
    bits[o++] = (v >> 5) & 1;
    bits[o++] = (v >> 4) & 1;
    bits[o++] = (v >> 3) & 1;
    bits[o++] = (v >> 2) & 1;
    bits[o++] = (v >> 1) & 1;
    bits[o++] = v & 1;
  }
  return bits;
}

/** Pack bits (MSB-first within each byte) back into bytes. */
export function bitsToBytes(bits: Uint8Array): Uint8Array {
  if (bits.length % 8 !== 0) {
    throw new RangeError(
      `bitsToBytes: bit count ${bits.length} is not a multiple of 8`,
    );
  }
  const out = new Uint8Array(bits.length / 8);
  let o = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | (bits[i + b]! & 1);
    out[o++] = v;
  }
  return out;
}
