/**
 * DSP building blocks shared by the transmitter and receiver.
 *
 * Complex convention: fft.js uses interleaved [re, im] arrays and its inverse
 * transform normalises by N. We build a full (Hermitian-symmetric) spectrum for
 * every OFDM symbol so the transmitted waveform is real.
 *
 * Everything band-dependent lives in a `PhyDsp` instance, one per band. The two
 * bands differ only in their absolute FFT bin range; timings, symbol counts and
 * QPSK/FEC arithmetic are identical.
 */
import FFT from "fft.js";
import {
  BINS_COUNT,
  CHIRP_SAMPLES,
  CP,
  DATA_POSITIONS,
  DATA_SYMBOLS,
  DEFAULT_BAND_ID,
  FS,
  N_FFT,
  PHY_BANDS,
  PILOT_POSITIONS,
  SYM,
  type BandId,
  type PhyBand,
} from "./constants";
import { mulberry32 } from "./prng";

const fftN = new FFT(N_FFT);

export const INV_SQRT2 = 1 / Math.SQRT2;

// ---------------------------------------------------------------------------
// QPSK (Gray): 00→(+1,+1), 01→(−1,+1), 11→(−1,−1), 10→(+1,−1), scaled 1/√2.
// ---------------------------------------------------------------------------

/**
 * Map two bits to a QPSK point. `bitA` is the first (more significant) bit of
 * the pair, `bitB` the second. Derivation from the contract's table:
 *   I = bitB ? -1 : +1,  Q = bitA ? -1 : +1.
 */
export function qpskPoint(bitA: number, bitB: number): [number, number] {
  const i = bitB ? -INV_SQRT2 : INV_SQRT2;
  const q = bitA ? -INV_SQRT2 : INV_SQRT2;
  return [i, q];
}

/** Active-bin spectrum, indexed by (bin - band.binFirst). */
export interface BinSpectrum {
  re: Float64Array;
  im: Float64Array;
}

/** Per-band precomputed tables and transforms. */
export interface PhyDsp {
  readonly band: PhyBand;
  readonly trainingWaveform: Float64Array;
  readonly chirp: Float64Array;
  readonly chirpEnergy: number;
  trainingBins(): { re: Float64Array; im: Float64Array };
  pilotBins(symbolIndex: number): { re: Float64Array; im: Float64Array };
  synthesizeSymbol(re: Float64Array, im: Float64Array): Float64Array;
  spectrumAt(samples: ArrayLike<number>, start: number): BinSpectrum;
}

function buildDsp(band: PhyBand): PhyDsp {
  // Training symbol: 129 BPSK bins from a fixed PRNG. Values are ±1
  // (|X|² = 1), matching QPSK's I² + Q² = 1, so training and data share the
  // same per-bin SNR.
  const trainRe = new Float64Array(BINS_COUNT);
  const trainIm = new Float64Array(BINS_COUNT);
  {
    const rnd = mulberry32(0xc0ffee11);
    for (let j = 0; j < BINS_COUNT; j++) trainRe[j] = rnd() < 0.5 ? -1 : 1;
  }

  // Data-symbol pilot values, one 17-point QPSK vector per symbol index.
  const pilotRe: Float64Array[] = [];
  const pilotIm: Float64Array[] = [];
  for (let s = 0; s < DATA_SYMBOLS; s++) {
    const seed = (0x51ed270b ^ Math.imul(s + 1, 0x9e3779b1)) >>> 0;
    const rnd = mulberry32(seed);
    const re = new Float64Array(PILOT_POSITIONS.length);
    const im = new Float64Array(PILOT_POSITIONS.length);
    for (let j = 0; j < PILOT_POSITIONS.length; j++) {
      const [i, q] = qpskPoint(rnd() < 0.5 ? 0 : 1, rnd() < 0.5 ? 0 : 1);
      re[j] = i;
      im[j] = q;
    }
    pilotRe.push(re);
    pilotIm.push(im);
  }

  // Fixed per-subcarrier phase scramble. Highly compressible payloads (long
  // zero runs → zero RS parity) would otherwise put identical QPSK points on
  // many bins, producing a coherent, very high-PAPR waveform and a much lower
  // RMS after peak normalisation. The receiver never needs this table: the
  // rotation is part of the channel estimate H[k] from the training symbols.
  const scrambleRe = new Float64Array(BINS_COUNT);
  const scrambleIm = new Float64Array(BINS_COUNT);
  {
    const rnd = mulberry32(0x7f4a7c15);
    for (let j = 0; j < BINS_COUNT; j++) {
      const a = 2 * Math.PI * rnd();
      scrambleRe[j] = Math.cos(a);
      scrambleIm[j] = Math.sin(a);
    }
  }

  const synthesizeSymbol = (re: Float64Array, im: Float64Array): Float64Array => {
    const spec = new Array<number>(2 * N_FFT).fill(0);
    for (let j = 0; j < BINS_COUNT; j++) {
      const k = band.binFirst + j;
      const r0 = re[j]!;
      const i0 = im[j]!;
      const sr = scrambleRe[j]!;
      const si = scrambleIm[j]!;
      // Fixed phase rotation, transparent to the receiver.
      const r = r0 * sr - i0 * si;
      const i = r0 * si + i0 * sr;
      spec[2 * k] = r;
      spec[2 * k + 1] = i;
      // Hermitian mirror: X[N-k] = conj(X[k]) keeps the time signal real.
      const mirror = N_FFT - k;
      spec[2 * mirror] = r;
      spec[2 * mirror + 1] = -i;
    }
    const out = fftN.createComplexArray();
    fftN.inverseTransform(out, spec);

    const time = new Float64Array(SYM);
    for (let i = 0; i < CP; i++) time[i] = out[2 * (N_FFT - CP + i)]!;
    for (let i = 0; i < N_FFT; i++) time[CP + i] = out[2 * i]!;
    return time;
  };

  // Chirp: linear sweep across the active band, Hann-windowed.
  const chirp = (() => {
    const n = CHIRP_SAMPLES;
    const out = new Float64Array(n);
    const f0 = (band.binFirst * FS) / N_FFT;
    const f1 = (band.binLast * FS) / N_FFT;
    const T = n / FS;
    const sweep = f1 - f0;
    for (let i = 0; i < n; i++) {
      const t = i / FS;
      const phase = 2 * Math.PI * (f0 * t + (0.5 * sweep * t * t) / T);
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      out[i] = hann * Math.sin(phase);
    }
    return out;
  })();

  let chirpEnergy = 0;
  for (let i = 0; i < chirp.length; i++) {
    const v = chirp[i]!;
    chirpEnergy += v * v;
  }

  const spectrumAt = (samples: ArrayLike<number>, start: number): BinSpectrum => {
    const data = new Array<number>(N_FFT).fill(0);
    const n = samples.length;
    const end = Math.min(N_FFT, Math.max(0, n - start));
    for (let i = 0; i < end; i++) data[i] = samples[start + i]!;

    const out = fftN.createComplexArray();
    fftN.realTransform(out, data);
    fftN.completeSpectrum(out);

    const re = new Float64Array(BINS_COUNT);
    const im = new Float64Array(BINS_COUNT);
    for (let j = 0; j < BINS_COUNT; j++) {
      const k = band.binFirst + j;
      re[j] = out[2 * k]!;
      im[j] = out[2 * k + 1]!;
    }
    return { re, im };
  };

  return {
    band,
    trainingWaveform: synthesizeSymbol(trainRe, trainIm),
    chirp,
    chirpEnergy,
    trainingBins: () => ({ re: trainRe, im: trainIm }),
    pilotBins: (symbolIndex: number) => ({
      re: pilotRe[symbolIndex]!,
      im: pilotIm[symbolIndex]!,
    }),
    synthesizeSymbol,
    spectrumAt,
  };
}

const DSP_CACHE = new Map<BandId, PhyDsp>();

/** Precomputed DSP tables for one band (built once per process). */
export function getDsp(band: BandId = DEFAULT_BAND_ID): PhyDsp {
  const cached = DSP_CACHE.get(band);
  if (cached) return cached;
  const built = buildDsp(PHY_BANDS[band]);
  DSP_CACHE.set(band, built);
  return built;
}

export { DATA_POSITIONS, PILOT_POSITIONS };

/** Wrap an angle to (−π, π]. */
export function principalAngle(a: number): number {
  return a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
}
