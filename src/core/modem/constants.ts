/**
 * Authoritative PHY constants (see docs/CONTRACTS.md, "Physical layer").
 * Everything here is derived from the contract; do not tune these values to
 * make a test pass.
 */
import { CODED_BYTES, PHY_CAPACITY, RS_CODED_BYTES } from "../fec/index";

export {
  CODED_BYTES,
  PHY_CAPACITY,
  RS_CODED_BYTES,
};

export const FS = 48_000;
export const N_FFT = 2048;
export const CP = 1024; // 21.3 ms; covers room echo + filter group delay
export const SYM = N_FFT + CP; // 3072

// Two interchangeable bands, identical in every other PHY parameter. The
// subcarrier spacing is FS/N_FFT = 23.4375 Hz, so shifting every bin by an
// integer keeps symbol timing, capacity and FEC untouched. Both bands are
// exactly 129 bins (3 kHz) wide; only the FFT bin range changes.
//
// standard: 16–19 kHz. High enough that most adults cannot hear it, and the
// top edge stays 1 kHz below the ~20 kHz anti-alias/rolloff cliff measured on
// typical phones and laptops.
// compat: 12–15 kHz. Audible to most adults, but sits entirely below the
// 16 kHz cutoff found on some cheap speakers/mics where the standard band
// produces "listening but no packets".
export type BandId = "standard" | "compat";

export interface PhyBand {
  id: BandId;
  /** Human-readable frequency range for UI. */
  label: string;
  binFirst: number;
  binLast: number;
}

export const PHY_BANDS: Record<BandId, PhyBand> = {
  standard: { id: "standard", label: "16–19 kHz", binFirst: 683, binLast: 811 },
  compat: { id: "compat", label: "12–15 kHz", binFirst: 512, binLast: 640 },
};

export const DEFAULT_BAND_ID: BandId = "standard";

/** Standard-band absolute bin indices, retained for contracts/tests. */
export const BIN_FIRST = PHY_BANDS.standard.binFirst; // 16_008 Hz
export const BIN_LAST = PHY_BANDS.standard.binLast; // 19_008 Hz
export const BINS_COUNT = 129;
export const BITS_PER_BIN = 2; // QPSK
export const BYTES_PER_SYMBOL = 28; // 112 bins * 2 bits / 8
export const DATA_SYMBOLS = 64;

/** Pilot positions relative to the band's first bin: every 8th → 17 pilots. */
export const PILOT_POSITIONS: readonly number[] = (() => {
  const out: number[] = [];
  for (let p = 0; p < BINS_COUNT; p++) if (p % 8 === 0) out.push(p);
  return out;
})();

/** Data positions relative to the band's first bin: the remaining 112 bins. */
export const DATA_POSITIONS: readonly number[] = (() => {
  const out: number[] = [];
  for (let p = 0; p < BINS_COUNT; p++) if (p % 8 !== 0) out.push(p);
  return out;
})();

export const PILOT_BINS: readonly number[] = PILOT_POSITIONS.map((p) => BIN_FIRST + p);
export const DATA_BINS: readonly number[] = DATA_POSITIONS.map((p) => BIN_FIRST + p);

if (DATA_POSITIONS.length !== 112) throw new Error("PHY: expected 112 data bins");
if (PILOT_POSITIONS.length !== 17) throw new Error("PHY: expected 17 pilot bins");
for (const band of Object.values(PHY_BANDS)) {
  if (band.binLast - band.binFirst + 1 !== BINS_COUNT) {
    throw new Error(`PHY: band ${band.id} must have ${BINS_COUNT} bins`);
  }
}

// Frame layout (absolute sample indices inside one transmitted frame).
export const SILENCE_PRE = 480;
export const CHIRP_SAMPLES = 2400; // 50 ms linear sweep across the active band, Hann
export const GAP_SAMPLES = 240;
export const SILENCE_POST = 480;
export const TRAINING_SYMBOLS = 2;

export const CHIRP_START = SILENCE_PRE; // 480
export const TRAINING_START = CHIRP_START + CHIRP_SAMPLES + GAP_SAMPLES; // 3120
export const DATA_START = TRAINING_START + TRAINING_SYMBOLS * SYM; // 9264

export const FRAME_SAMPLES =
  SILENCE_PRE +
  CHIRP_SAMPLES +
  GAP_SAMPLES +
  TRAINING_SYMBOLS * SYM +
  DATA_SYMBOLS * SYM +
  SILENCE_POST; // 206352, 4.299 s

/** Samples from chirp onset to frame end (the post-silence is the tail). */
export const FRAME_AFTER_CHIRP = TRAINING_START - CHIRP_START + TRAINING_SYMBOLS * SYM + DATA_SYMBOLS * SYM + SILENCE_POST;

// Relative offsets used by the receiver, measured from the chirp onset.
export const TRAIN_OFFSET = TRAINING_START - CHIRP_START; // 2640
export const DATA_OFFSET = DATA_START - CHIRP_START; // 8784

// Transmit wave shaping.
export const PEAK_AMPLITUDE = 0.95;
export const FADE_SAMPLES = 240; // 5 ms

// Sanity checks: the contract's arithmetic must hold exactly.
if (FRAME_SAMPLES !== 206_352) throw new Error("PHY: bad frame length");
if (TRAIN_OFFSET !== 2640) throw new Error("PHY: bad training offset");
if (DATA_OFFSET !== 8784) throw new Error("PHY: bad data offset");
if (CODED_BYTES !== DATA_SYMBOLS * BYTES_PER_SYMBOL) {
  throw new Error("PHY: coded-byte count mismatch");
}
