import FFT from "fft.js";

/** Deterministic, fast PRNG (mulberry32). Returns uniform floats in [0, 1). */
export function makePrng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal sample from a uniform PRNG (Box–Muller). */
export function gaussian(prng: () => number): number {
  let u1 = prng();
  const u2 = prng();
  if (u1 < 1e-12) u1 = 1e-12;
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export interface ChannelOptions {
  /** In-band (≈16–19 kHz) signal-to-noise ratio in dB. Undefined = no noise. */
  snrDb?: number;
  /** Linear amplitude gain. Default 1. */
  gain?: number;
  /** Output/input sample-rate ratio, e.g. 1 + 100e-6. Default 1. */
  resampleRatio?: number;
  /** Brickwall bandpass with 200 Hz cosine skirts, in Hz. Default null. */
  bandpass?: [number, number] | null;
  /**
   * Causal Butterworth low-pass, approximating a speaker/mic rolloff.
   * A number is the −3 dB cutoff; `order` defaults to 4.
   */
  lowpass?: { hz: number; order?: number } | null;
  /** Echo taps. */
  echoes?: { delayMs: number; gain: number }[];
  /**
   * Frequency band used to define signal power and calibrate AWGN, in Hz.
   * Defaults to the standard 16–19 kHz band; pass [12_000, 15_000] for the
   * compatibility band.
   */
  band?: [number, number];  /** Hard clip threshold. Default 1. */
  clip?: number;
  /** PRNG seed for noise. Default 1. */
  seed?: number;
}

const FS = 48_000;
// Keep in sync with the modem's active bins (BIN_FIRST=683, BIN_LAST=811 at
// 48 kHz / 2048 FFT). Noise is calibrated over this 16–19 kHz band.
const BAND_LO = 16_000;
const BAND_HI = 19_000;
const SKIRT = 200;

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/** One-sided power in the modem band, calibrated so a full-scale sine has power A²/2. */
export function inBandPower(samples: Float32Array | number[], band: [number, number] = [BAND_LO, BAND_HI]): number {
  const n = samples.length;
  // fft.js requires length > 1; a single sample carries no meaningful band power.
  if (n < 2) return 0;
  const m = nextPow2(n);
  const fft = new FFT(m);
  const out = fft.createComplexArray();
  const padded = new Array<number>(m).fill(0);
  for (let i = 0; i < n; i++) padded[i] = samples[i]!;
  fft.realTransform(out, padded);
  fft.completeSpectrum(out);
  const binHz = FS / m;
  const k0 = Math.max(1, Math.ceil(band[0] / binHz));
  const k1 = Math.min(m / 2 - 1, Math.floor(band[1] / binHz));
  let p = 0;
  for (let k = k0; k <= k1; k++) {
    const re = out[2 * k]!;
    const im = out[2 * k + 1]!;
    p += (2 * (re * re + im * im)) / (m * m);
  }
  // Undo the zero-padding dilution so this is the average power over the input samples.
  return (p * m) / n;
}

function resampleLinear(samples: Float32Array, ratio: number): Float32Array {
  if (samples.length === 0) return new Float32Array(0);
  if (Math.abs(ratio - 1) < 1e-12) return samples.slice();
  const outLen = Math.max(1, Math.round(samples.length * ratio));
  const out = new Float32Array(outLen);
  const inv = 1 / ratio;
  const last = samples.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * inv;
    const i0 = Math.floor(pos);
    if (i0 >= last) {
      out[i] = samples[last]!;
      continue;
    }
    const frac = pos - i0;
    out[i] = samples[i0]! * (1 - frac) + samples[i0 + 1]! * frac;
  }
  return out;
}

function applyBandpass(samples: Float32Array, lo: number, hi: number): Float32Array {
  const n = samples.length;
  const m = nextPow2(n * 2);
  const fft = new FFT(m);
  const spec = fft.createComplexArray();
  const input = new Array<number>(m).fill(0);
  for (let i = 0; i < n; i++) input[i] = samples[i]!;
  fft.realTransform(spec, input);
  fft.completeSpectrum(spec);

  const binHz = FS / m;
  for (let k = 0; k < m; k++) {
    const f = k <= m / 2 ? k * binHz : (m - k) * binHz;
    let g = 1;
    if (f < lo - SKIRT || f > hi + SKIRT) g = 0;
    else if (f < lo) g = 0.5 - 0.5 * Math.cos((Math.PI * (f - (lo - SKIRT))) / SKIRT);
    else if (f > hi) g = 0.5 + 0.5 * Math.cos((Math.PI * (f - hi)) / SKIRT);
    spec[2 * k] = spec[2 * k]! * g;
    spec[2 * k + 1] = spec[2 * k + 1]! * g;
  }

  const inv = fft.createComplexArray();
  fft.inverseTransform(inv, spec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = inv[2 * i]!;
  return out;
}

/**
 * Causal Butterworth low-pass as a cascade of biquads. Unlike the brickwall
 * `bandpass`, this preserves the real-device properties that break a high
 * band: steep rolloff, group delay and phase distortion near the cutoff.
 */
function applyLowpass(samples: Float32Array, hz: number, order: number): Float32Array {
  if (samples.length === 0) return samples;
  const sections = Math.max(1, Math.ceil(order / 2));
  let x = samples;
  for (let s = 0; s < sections; s++) {
    const q = 1 / (2 * Math.cos((Math.PI * (2 * s + 1)) / (2 * sections * 2)));
    const w0 = (2 * Math.PI * hz) / FS;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    const b0 = (1 - cos) / 2 / a0;
    const b1 = (1 - cos) / a0;
    const b2 = b0;
    const a1 = (-2 * cos) / a0;
    const a2 = (1 - alpha) / a0;

    const out = new Float32Array(x.length);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i]!;
      const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = v;
      y2 = y1;
      y1 = y;
      out[i] = y;
    }
    x = out;
  }
  return x;
}

/**
 * Deterministic simulated acoustic channel:
 * echoes → clock resample → bandpass → gain → AWGN → clip.
 */
export function impair(samples: Float32Array, opts: ChannelOptions = {}): Float32Array {
  const {
    snrDb,
    gain = 1,
    resampleRatio = 1,
    bandpass = null,
    lowpass = null,
    echoes = [],
    clip = 1,
    seed = 1,
    band = [BAND_LO, BAND_HI],
  } = opts;

  let x: Float32Array = Float32Array.from(samples);
  if (x.length === 0) return x;

  if (echoes.length > 0) {
    const withEcho = Float32Array.from(x);
    for (const echo of echoes) {
      const delay = Math.max(0, Math.round((echo.delayMs / 1000) * FS));
      const g = echo.gain;
      for (let i = delay; i < withEcho.length; i++) {
        withEcho[i] = withEcho[i]! + x[i - delay]! * g;
      }
    }
    x = withEcho;
  }

  x = resampleLinear(x, resampleRatio);
  if (bandpass) x = applyBandpass(x, bandpass[0], bandpass[1]);
  if (lowpass) x = applyLowpass(x, lowpass.hz, lowpass.order ?? 4);
  if (gain !== 1) for (let i = 0; i < x.length; i++) x[i] = x[i]! * gain;

  if (snrDb !== undefined) {
    const p = inBandPower(x, band);
    if (p > 0) {
      const snrLin = 10 ** (snrDb / 10);
      const bandWidth = band[1] - band[0];
      const variance = (p / snrLin) * (FS / 2) / bandWidth;
      const sigma = Math.sqrt(variance);
      const prng = makePrng(seed);
      for (let i = 0; i < x.length; i++) x[i] = x[i]! + gaussian(prng) * sigma;
    }
  }

  if (clip !== undefined && clip !== Infinity) {
    for (let i = 0; i < x.length; i++) {
      const v = x[i]!;
      if (v > clip) x[i] = clip;
      else if (v < -clip) x[i] = -clip;
    }
  }

  return x;
}
