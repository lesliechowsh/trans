import FFT from "fft.js";
import { DEFAULT_AUDIBLE_CUTOFF_HZ } from "./profiles";

/** Default Hann onset/offset burst fade duration in milliseconds. */
export const DEFAULT_FADE_MS = 20;
/** Default linear amplitude ceiling keeping consumer speakers strictly linear. */
export const DEFAULT_LINEAR_CEILING = 0.35;
/** Default RX Butterworth high-pass cutoff stripping computer fan & speech noise. */
export const DEFAULT_RX_HIGHPASS_HZ = 17_500;
/** Default RX band-limited soft AGC target RMS. */
export const DEFAULT_RX_TARGET_RMS = 0.12;
/** Default RX soft AGC maximum gain multiplier. */
export const DEFAULT_RX_MAX_GAIN = 15;
/** Default RX soft AGC linear peak ceiling. */
export const DEFAULT_RX_PEAK_CEILING = 0.85;
/** Minimum ultrasonic RMS required before soft AGC engages (prevents boosting dead silence). */
export const DEFAULT_RX_NOISE_GATE_RMS = 1e-4;
/** Threshold distinguishing real waveform samples from leading/trailing digital silence. */
const ACTIVE_SAMPLE_EPS = 1e-5;
/** Padding samples around zero-phase filtering so filter impulse responses settle cleanly. */
const FILTER_PAD_SAMPLES = 128;
/** Welch PSD FFT length (48000 / 4096 = 11.71875 Hz bin resolution). */
const PSD_FFT_SIZE = 4096;
/** Short gain ramp length (samples) inside RX soft AGC to prevent chunk-edge steps. */
const RX_AGC_RAMP_SAMPLES = 64;

/** Exact Butterworth Q factors for a cascaded 4th-order (2-biquad) section. */
const BUTTERWORTH_4TH_Q: readonly [number, number] = [
  1 / (2 * Math.cos(Math.PI / 8)),
  1 / (2 * Math.cos((3 * Math.PI) / 8)),
];

export interface AudibleLeakageReport {
  readonly inBandPowerDb: number;
  readonly belowCutoffPowerDb: number;
  /** Ratio of audible (< audibleCutoffHz) power to ultrasonic in-band power in dBc. */
  readonly leakageDbc: number;
  readonly peakAudibleFreqHz: number;
}

export interface BoundaryDiscontinuityReport {
  readonly firstActiveIndex: number;
  readonly lastActiveIndex: number;
  readonly onsetJump: number;
  readonly offsetJump: number;
  readonly edgeEnvelopeRatio: number;
}

/**
 * Locate the actual non-zero burst bounds (`|x| > 1e-5`) and apply a smooth
 * half-Hann fade-in and fade-out. Never wastes the fade on leading/trailing
 * digital silence.
 */
export function applyBurstEnvelope(
  pcm: Float32Array,
  sampleRate: number,
  fadeMs = DEFAULT_FADE_MS,
): Float32Array {
  const out = Float32Array.from(pcm);
  if (out.length === 0 || sampleRate <= 0 || fadeMs <= 0) {
    return out;
  }

  let firstActive = -1;
  let lastActive = -1;
  for (let i = 0; i < out.length; i++) {
    if (Math.abs(out[i]!) > ACTIVE_SAMPLE_EPS) {
      firstActive = i;
      break;
    }
  }
  if (firstActive < 0) {
    return out;
  }
  for (let i = out.length - 1; i >= firstActive; i--) {
    if (Math.abs(out[i]!) > ACTIVE_SAMPLE_EPS) {
      lastActive = i;
      break;
    }
  }

  const activeLen = lastActive - firstActive + 1;
  const fadeSamples = Math.min(
    Math.round((fadeMs / 1000) * sampleRate),
    Math.floor(activeLen / 2),
  );
  if (fadeSamples <= 1) {
    return out;
  }

  for (let i = 0; i < fadeSamples; i++) {
    const w = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
    out[firstActive + i] = out[firstActive + i]! * w;
    out[lastActive - i] = out[lastActive - i]! * w;
  }
  return out;
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function designHighPassBiquad(cutoffHz: number, sampleRate: number, q: number): BiquadCoeffs {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cos) / 2 / a0,
    b1: -(1 + cos) / a0,
    b2: (1 + cos) / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

function runBiquadForward(input: Float32Array, c: BiquadCoeffs): Float32Array<ArrayBuffer> {
  const out = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i]!;
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    out[i] = y0;
  }
  return out;
}

function runBiquadBackward(input: Float32Array, c: BiquadCoeffs): Float32Array<ArrayBuffer> {
  const out = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = input.length - 1; i >= 0; i--) {
    const x0 = input[i]!;
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    out[i] = y0;
  }
  return out;
}

/**
 * Zero-phase cascaded 4th-order Butterworth high-pass filter (forward-backward
 * 2-biquad cascade → 8th-order magnitude response, zero phase distortion) plus
 * strictly linear peak ceiling (`<= 0.35`) so speakers never enter nonlinear
 * clipping or generate audible intermodulation difference tones.
 */
export function applyUltrasonicHighPass(
  pcm: Float32Array,
  sampleRate: number,
  cutoffHz: number,
  ceiling = DEFAULT_LINEAR_CEILING,
): Float32Array {
  if (pcm.length === 0) return new Float32Array(0);
  if (sampleRate <= 0) return Float32Array.from(pcm);

  const clampedCutoff = Math.min(Math.max(cutoffHz, 100), sampleRate * 0.45);
  const padded = new Float32Array(pcm.length + FILTER_PAD_SAMPLES * 2);
  padded.set(pcm, FILTER_PAD_SAMPLES);

  let buf = padded;
  for (const q of BUTTERWORTH_4TH_Q) {
    const coeffs = designHighPassBiquad(clampedCutoff, sampleRate, q);
    buf = runBiquadBackward(runBiquadForward(buf, coeffs), coeffs);
  }

  const out = buf.slice(FILTER_PAD_SAMPLES, FILTER_PAD_SAMPLES + pcm.length);

  // Strictly linear ceiling (zero harmonic distortion / zero IMD).
  if (ceiling > 0) {
    let peak = 0;
    for (let i = 0; i < out.length; i++) {
      const a = Math.abs(out[i]!);
      if (a > peak) peak = a;
    }
    if (peak > ceiling) {
      const scale = ceiling / peak;
      for (let i = 0; i < out.length; i++) {
        out[i] = out[i]! * scale;
      }
    }
  }

  return out;
}

/** Full TX safety conditioning chain: burst envelope -> HPF + linear ceiling -> edge taper. */
export function conditionUltrasonicTx(
  pcm: Float32Array,
  sampleRate: number,
  cutoffHz: number,
  fadeMs = DEFAULT_FADE_MS,
  ceiling = DEFAULT_LINEAR_CEILING,
): Float32Array {
  const faded = applyBurstEnvelope(pcm, sampleRate, fadeMs);
  const filtered = applyUltrasonicHighPass(faded, sampleRate, cutoffHz, ceiling);
  // Short post-filter edge taper guarantees strict zero onset/offset after zero-phase ringing.
  return applyBurstEnvelope(filtered, sampleRate, Math.min(fadeMs, 10));
}

/**
 * Measure digital out-of-band audible spectral leakage using a 4096-point
 * Hann-windowed Welch PSD. Used by CI inaudibility gates (`leakageDbc <= -70`).
 */
export function measureAudibleLeakageDb(
  pcm: Float32Array,
  sampleRate: number,
  audibleCutoffHz = DEFAULT_AUDIBLE_CUTOFF_HZ,
  bandMinHz = 18_000,
  bandMaxHz = 21_000,
): AudibleLeakageReport {
  if (pcm.length === 0 || sampleRate <= 0) {
    return {
      inBandPowerDb: -300,
      belowCutoffPowerDb: -300,
      leakageDbc: -Infinity,
      peakAudibleFreqHz: 0,
    };
  }

  const fft = new FFT(PSD_FFT_SIZE);
  const spec = fft.createComplexArray();
  const frame = new Array<number>(PSD_FFT_SIZE);
  const hann = new Float64Array(PSD_FFT_SIZE);
  for (let i = 0; i < PSD_FFT_SIZE; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (PSD_FFT_SIZE - 1)));
  }

  const half = PSD_FFT_SIZE / 2;
  const psd = new Float64Array(half);
  const hop = PSD_FFT_SIZE / 2;
  const frameStarts: number[] = [];

  if (pcm.length <= PSD_FFT_SIZE) {
    frameStarts.push(0);
  } else {
    for (let off = 0; off + PSD_FFT_SIZE <= pcm.length; off += hop) {
      frameStarts.push(off);
    }
  }

  for (const off of frameStarts) {
    for (let i = 0; i < PSD_FFT_SIZE; i++) {
      const idx = off + i;
      frame[i] = idx < pcm.length ? pcm[idx]! * hann[i]! : 0;
    }
    fft.realTransform(spec, frame);
    for (let k = 1; k < half; k++) {
      const re = spec[2 * k]!;
      const im = spec[2 * k + 1]!;
      psd[k] = psd[k]! + re * re + im * im;
    }
  }

  const binHz = sampleRate / PSD_FFT_SIZE;
  let inBandPower = 0;
  let belowCutoffPower = 0;
  let peakAudiblePower = -1;
  let peakAudibleFreqHz = 0;

  for (let k = 1; k < half; k++) {
    const f = k * binHz;
    const p = psd[k]!;
    if (f >= bandMinHz && f <= bandMaxHz) {
      inBandPower += p;
    }
    if (f >= 20 && f < audibleCutoffHz) {
      belowCutoffPower += p;
      if (p > peakAudiblePower) {
        peakAudiblePower = p;
        peakAudibleFreqHz = f;
      }
    }
  }

  const inBandPowerDb = 10 * Math.log10(Math.max(inBandPower, 1e-30));
  const belowCutoffPowerDb = 10 * Math.log10(Math.max(belowCutoffPower, 1e-30));
  const leakageDbc =
    inBandPower > 0 ? 10 * Math.log10(Math.max(belowCutoffPower, 1e-30) / inBandPower) : -Infinity;

  return {
    inBandPowerDb,
    belowCutoffPowerDb,
    leakageDbc,
    peakAudibleFreqHz,
  };
}

/** Measure onset/offset edge smoothness to guarantee zero boundary clicks. */
export function measureBoundaryDiscontinuity(
  pcm: Float32Array,
  sampleRate: number,
): BoundaryDiscontinuityReport {
  let firstActive = -1;
  let lastActive = -1;
  let peak = 0;

  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]!);
    if (a > peak) peak = a;
    if (a > ACTIVE_SAMPLE_EPS) {
      if (firstActive < 0) firstActive = i;
      lastActive = i;
    }
  }

  if (firstActive < 0 || peak === 0) {
    return {
      firstActiveIndex: -1,
      lastActiveIndex: -1,
      onsetJump: 0,
      offsetJump: 0,
      edgeEnvelopeRatio: 0,
    };
  }

  const onsetJump = Math.abs(pcm[firstActive]!);
  const offsetJump = Math.abs(pcm[lastActive]!);
  const edgeWindow = Math.max(1, Math.min(Math.round(sampleRate * 0.001), Math.floor((lastActive - firstActive + 1) / 4)));
  let edgePeak = 0;
  for (let i = 0; i < edgeWindow; i++) {
    const aStart = Math.abs(pcm[firstActive + i]!);
    const aEnd = Math.abs(pcm[lastActive - i]!);
    if (aStart > edgePeak) edgePeak = aStart;
    if (aEnd > edgePeak) edgePeak = aEnd;
  }

  return {
    firstActiveIndex: firstActive,
    lastActiveIndex: lastActive,
    onsetJump,
    offsetJump,
    edgeEnvelopeRatio: edgePeak / peak,
  };
}

export interface UltrasonicRxFilterOptions {
  readonly sampleRate: number;
  readonly cutoffHz?: number;
  readonly targetRms?: number;
  readonly maxGain?: number;
  readonly peakCeiling?: number;
  readonly noiseGateRms?: number;
}

interface StatefulBiquadStage {
  readonly coeffs: BiquadCoeffs;
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

/**
 * Stateful streaming RX pre-filter for real-room ultrasonic reception:
 * 1. Cascaded 2-stage (4th-order) Butterworth HPF at 17.5 kHz maintaining biquad
 *    delay state across consecutive `process()` chunks (zero boundary clicks),
 *    stripping >50–90 dB of computer fan noise, AC hum, keyboard clicks, and speech.
 * 2. Band-limited soft RMS AGC gently lifting weak 1 m ultrasonic bursts into
 *    ggwave's optimal dynamic range while leaving dead silence unamplified.
 */
export class UltrasonicRxFilter {
  readonly sampleRate: number;
  readonly cutoffHz: number;
  private readonly targetRms: number;
  private readonly maxGain: number;
  private readonly peakCeiling: number;
  private readonly noiseGateRms: number;
  private readonly stages: StatefulBiquadStage[];
  private lastGain = 1;
  private wasSilent = true;

  constructor(options: UltrasonicRxFilterOptions) {
    if (!Number.isFinite(options.sampleRate) || options.sampleRate <= 0) {
      throw new RangeError(`UltrasonicRxFilter requires positive sampleRate, got ${options.sampleRate}`);
    }
    this.sampleRate = options.sampleRate;
    const rawCutoff = options.cutoffHz ?? DEFAULT_RX_HIGHPASS_HZ;
    this.cutoffHz = Math.min(Math.max(rawCutoff, 100), this.sampleRate * 0.45);
    this.targetRms = options.targetRms ?? DEFAULT_RX_TARGET_RMS;
    this.maxGain = options.maxGain ?? DEFAULT_RX_MAX_GAIN;
    this.peakCeiling = options.peakCeiling ?? DEFAULT_RX_PEAK_CEILING;
    this.noiseGateRms = options.noiseGateRms ?? DEFAULT_RX_NOISE_GATE_RMS;

    this.stages = BUTTERWORTH_4TH_Q.map((q) => ({
      coeffs: designHighPassBiquad(this.cutoffHz, this.sampleRate, q),
      x1: 0,
      x2: 0,
      y1: 0,
      y2: 0,
    }));
  }

  /** Filter and level-condition an arbitrary-sized streaming mono PCM chunk. */
  process(samples: Float32Array): Float32Array {
    const n = samples.length;
    if (n === 0) return new Float32Array(0);

    const out = new Float32Array(n);
    const s0 = this.stages[0]!;
    const s1 = this.stages[1]!;
    const c0 = s0.coeffs;
    const c1 = s1.coeffs;

    let s0x1 = s0.x1;
    let s0x2 = s0.x2;
    let s0y1 = s0.y1;
    let s0y2 = s0.y2;

    let s1x1 = s1.x1;
    let s1x2 = s1.x2;
    let s1y1 = s1.y1;
    let s1y2 = s1.y2;

    let sumSq = 0;
    let peak = 0;

    for (let i = 0; i < n; i++) {
      const x0 = samples[i]!;
      const m0 = c0.b0 * x0 + c0.b1 * s0x1 + c0.b2 * s0x2 - c0.a1 * s0y1 - c0.a2 * s0y2;
      s0x2 = s0x1;
      s0x1 = x0;
      s0y2 = s0y1;
      s0y1 = m0;

      const y0 = c1.b0 * m0 + c1.b1 * s1x1 + c1.b2 * s1x2 - c1.a1 * s1y1 - c1.a2 * s1y2;
      s1x2 = s1x1;
      s1x1 = m0;
      s1y2 = s1y1;
      s1y1 = y0;

      out[i] = y0;
      sumSq += y0 * y0;
      const absY = Math.abs(y0);
      if (absY > peak) peak = absY;
    }

    s0.x1 = s0x1;
    s0.x2 = s0x2;
    s0.y1 = s0y1;
    s0.y2 = s0y2;
    s1.x1 = s1x1;
    s1.x2 = s1x2;
    s1.y1 = s1y1;
    s1.y2 = s1y2;

    const rms = Math.sqrt(sumSq / n);
    let nextGain = 1;
    if (rms > this.noiseGateRms) {
      const rawGain = Math.min(this.maxGain, this.targetRms / rms);
      const blendedGain = this.wasSilent ? rawGain : this.lastGain * 0.5 + rawGain * 0.5;
      nextGain = peak > 0 ? Math.min(blendedGain, this.peakCeiling / peak) : blendedGain;
      this.wasSilent = false;
    } else {
      this.wasSilent = true;
    }

    const ceilingGain = peak > 0 ? this.peakCeiling / peak : this.maxGain;
    const startGain = Math.min(this.lastGain, ceilingGain);
    const ramp = Math.min(RX_AGC_RAMP_SAMPLES, n);
    for (let i = 0; i < ramp; i++) {
      const g = startGain + ((nextGain - startGain) * (i + 1)) / ramp;
      out[i] = out[i]! * g;
    }
    if (nextGain !== 1) {
      for (let i = ramp; i < n; i++) {
        out[i] = out[i]! * nextGain;
      }
    }
    this.lastGain = nextGain;
    return out;
  }

  /** Clear biquad filter state and AGC history. */
  reset(): void {
    for (const stage of this.stages) {
      stage.x1 = 0;
      stage.x2 = 0;
      stage.y1 = 0;
      stage.y2 = 0;
    }
    this.lastGain = 1;
    this.wasSilent = true;
  }
}
