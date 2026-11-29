/**
 * OFDM receiver: streaming chirp synchronisation, fine training alignment,
 * carrier-offset estimation, channel equalisation, per-symbol pilot phase
 * tracking, QPSK demapping and RS decoding.
 *
 * The receiver is deliberately incremental: samples are appended to a bounded
 * buffer and scanned in overlapping FFT windows, so it works with arbitrary
 * `push()` chunk sizes (including one sample at a time) without losing frames.
 *
 * One `PacketReceiver` monitors one band. The worker runs one per supported
 * band, so a sender may use either band without any negotiation.
 */
import FFT from "fft.js";
import {
  BYTES_PER_SYMBOL,
  BINS_COUNT,
  CHIRP_SAMPLES,
  CODED_BYTES,
  CP,
  DATA_POSITIONS,
  DATA_OFFSET,
  DATA_SYMBOLS,
  DEFAULT_BAND_ID,
  FRAME_AFTER_CHIRP,
  N_FFT,
  PILOT_POSITIONS,
  RS_CODED_BYTES,
  SYM,
  TRAIN_OFFSET,
  type BandId,
} from "./constants";
import {
  getDsp,
  principalAngle,
  qpskPoint,
  type PhyDsp,
} from "./dsp";
import { deinterleave, rsDecode } from "../fec/index";

/** Samples scanned per chirp-search window (power of two for the FFT). */
const SCAN_WINDOW = 8192;
/** Search radius for fine training alignment, in samples. */
const SEARCH_RADIUS = 256;
/** Normalised matched-filter threshold for chirp acquisition. */
const CHIRP_THRESHOLD = 0.25;
/** Minimum normalised correlation with the known training waveform. */
const TRAINING_THRESHOLD = 0.18;

const CORR_FFT_SIZE = nextPow2(SCAN_WINDOW + CHIRP_SAMPLES - 1);
const corrFft = new FFT(CORR_FFT_SIZE);

/**
 * Smallest number of samples after a chirp onset that makes the final data
 * symbol's FFT window available even in the worst-case alignment. A slightly
 * compressed (negative drift) recording still satisfies this.
 */
const MIN_AFTER_CHIRP =
  DATA_OFFSET + (DATA_SYMBOLS - 1) * SYM + CP + N_FFT + SEARCH_RADIUS + 24;

/** Local FFT-bin index → pilot ordinal (−1 for data bins). */
const PILOT_INDEX_OF_POS = new Int16Array(BINS_COUNT).fill(-1);
PILOT_POSITIONS.forEach((pos, j) => {
  PILOT_INDEX_OF_POS[pos] = j;
});
/** Local FFT-bin index → data ordinal (−1 for pilot bins). */
const DATA_INDEX_OF_POS = new Int16Array(BINS_COUNT).fill(-1);
DATA_POSITIONS.forEach((pos, j) => {
  DATA_INDEX_OF_POS[pos] = j;
});

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

interface ChirpHit {
  /** Position of the chirp onset within the scanned block. */
  position: number;
  /** Normalised matched-filter value at that position. */
  score: number;
}

interface Alignment {
  /** Start of the training symbol's cyclic prefix within `frame`. */
  offset: number;
  score: number;
}

interface PhaseModel {
  /** Constant part of the derotation actually applied (CFO prediction + intercept). */
  rot0: number;
  /** Fitted phase slope per subcarrier bin. */
  slope: number;
}

/** One band's demodulator: all band-dependent tables plus decode pipeline. */
export class Demodulator {
  readonly band: BandId;
  private readonly dsp: PhyDsp;
  private readonly chirpRevSpectrum: number[];
  private readonly trainWaveEnergy: number;

  constructor(band: BandId = DEFAULT_BAND_ID) {
    this.band = band;
    this.dsp = getDsp(band);
    this.chirpRevSpectrum = (() => {
      const data = new Array<number>(CORR_FFT_SIZE).fill(0);
      const chirp = this.dsp.chirp;
      for (let i = 0; i < CHIRP_SAMPLES; i++) data[i] = chirp[CHIRP_SAMPLES - 1 - i]!;
      const out = corrFft.createComplexArray();
      corrFft.realTransform(out, data);
      corrFft.completeSpectrum(out);
      return out;
    })();
    let energy = 0;
    for (let i = 0; i < this.dsp.trainingWaveform.length; i++) {
      energy += this.dsp.trainingWaveform[i]! * this.dsp.trainingWaveform[i]!;
    }
    this.trainWaveEnergy = energy;
  }

  /**
   * Normalised matched-filter chirp acquisition over one block.
   *
   * r[p] = Σ x[p+i]·c[i] is computed as a linear convolution with the reversed
   * chirp; normalising by sqrt(Σx²·Σc²) makes the statistic independent of gain
   * and of full-band vs in-band noise scaling.
   */
  detectChirp(block: Float32Array): ChirpHit | null {
    const W = SCAN_WINDOW;
    const L = CHIRP_SAMPLES;
    const valid = W - L;

    const data = new Array<number>(CORR_FFT_SIZE).fill(0);
    for (let i = 0; i < W; i++) data[i] = block[i]!;

    const spectrum = corrFft.createComplexArray();
    corrFft.realTransform(spectrum, data);
    corrFft.completeSpectrum(spectrum);

    const product = new Array<number>(2 * CORR_FFT_SIZE);
    for (let i = 0; i < product.length; i += 2) {
      const ar = spectrum[i]!;
      const ai = spectrum[i + 1]!;
      const br = this.chirpRevSpectrum[i]!;
      const bi = this.chirpRevSpectrum[i + 1]!;
      product[i] = ar * br - ai * bi;
      product[i + 1] = ar * bi + ai * br;
    }
    const conv = corrFft.createComplexArray();
    corrFft.inverseTransform(conv, product);

    // Sliding window energy Σ x[p..p+L)².
    let energy = 0;
    for (let i = 0; i < L; i++) energy += block[i]! * block[i]!;

    let best = -Infinity;
    let bestPos = -1;
    for (let p = 0; p <= valid; p++) {
      const r = conv[2 * (p + L - 1)]!;
      const denom = Math.sqrt(Math.max(energy, 0) * this.dsp.chirpEnergy) + 1e-12;
      const score = r / denom;
      if (score > best) {
        best = score;
        bestPos = p;
      }
      energy -= block[p]! * block[p]!;
      if (p + L < W) energy += block[p + L]! * block[p + L]!;
    }

    if (bestPos < 0 || best < CHIRP_THRESHOLD) return null;
    // Local-peak test: guard against plateau artefacts at window edges.
    const at = (p: number): number => {
      if (p < 0 || p > valid) return -Infinity;
      let e = 0;
      for (let i = 0; i < L; i++) {
        const v = block[p + i]!;
        e += v * v;
      }
      const r = conv[2 * (p + L - 1)]!;
      return r / (Math.sqrt(Math.max(e, 0) * this.dsp.chirpEnergy) + 1e-12);
    };
    if (best < at(bestPos - 1) || best < at(bestPos + 1)) return null;
    return { position: bestPos, score: best };
  }

  /**
   * Least-squares-free fine alignment: normalised correlation of the known
   * training waveform (CP + useful part) against a ±SEARCH_RADIUS window.
   */
  private fineAlign(frame: Float32Array): Alignment {
    const n = frame.length;
    const prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + frame[i]! * frame[i]!;

    const ref = this.dsp.trainingWaveform;
    const refLen = ref.length;
    let bestOffset = DATA_OFFSET - 2 * SYM;
    let bestScore = -Infinity;

    const lo = Math.max(0, bestOffset - SEARCH_RADIUS);
    const hi = Math.min(n - refLen, bestOffset + SEARCH_RADIUS);
    for (let o = lo; o <= hi; o++) {
      let dot = 0;
      for (let i = 0; i < refLen; i++) dot += frame[o + i]! * ref[i]!;
      const e = prefix[o + refLen]! - prefix[o]!;
      const score = dot / (Math.sqrt(Math.max(e, 0) * this.trainWaveEnergy) + 1e-12);
      if (score > bestScore) {
        bestScore = score;
        bestOffset = o;
      }
    }
    return { offset: bestOffset, score: bestScore };
  }

  /**
   * Equalise and derotate one data symbol, optionally demapping it.
   *
   * The returned model is the total phase that was removed from the equalised
   * constellation. A later decision-directed pass can therefore undo exactly the
   * same rotation when turning decisions back into channel observations.
   */
  private processSymbol(
    frame: Float32Array,
    dataStart0: number,
    hRe: Float64Array,
    hIm: Float64Array,
    s: number,
    dphi: number,
    bytes: Uint8Array | null,
    zRe: Float64Array,
    zIm: Float64Array,
  ): PhaseModel {
    const y = this.dsp.spectrumAt(frame, dataStart0 + s * SYM + CP);

    // Zero-forcing equalisation (the channel is treated as flat per bin).
    for (let j = 0; j < BINS_COUNT; j++) {
      const hr = hRe[j]!;
      const hi = hIm[j]!;
      const den = hr * hr + hi * hi;
      if (den < 1e-12) {
        zRe[j] = 0;
        zIm[j] = 0;
      } else {
        const yr = y.re[j]!;
        const yi = y.im[j]!;
        zRe[j] = (yr * hr + yi * hi) / den;
        zIm[j] = (yi * hr - yr * hi) / den;
      }
    }

    // Common-phase prediction from the training-symbol CFO estimate. The fitted
    // intercept below absorbs any residual or estimation error.
    const cfoPhase = (1.5 + s) * dphi;
    const cc = Math.cos(cfoPhase);
    const cs = Math.sin(cfoPhase);
    for (let j = 0; j < BINS_COUNT; j++) {
      const r = zRe[j]!;
      const i = zIm[j]!;
      zRe[j] = r * cc + i * cs;
      zIm[j] = i * cc - r * cs;
    }

    // Residual phase tracking: a timing/clock offset adds a phase ramp
    // φ(k) = a + b·k across subcarriers. Unwrap the pilot phases (adjacent
    // pilot spacing is 8 bins, so the true step stays well below π for the
    // supported drift) and fit the line by least squares. Using all 17 pilots
    // is ~12 dB less noisy than differencing adjacent pilots. Band-relative
    // positions are equivalent to absolute bins here: a constant shift only
    // changes the fitted intercept.
    const pilots = this.dsp.pilotBins(s);
    const P = PILOT_POSITIONS.length;
    const dTheta = new Float64Array(P);
    for (let jp = 0; jp < P; jp++) {
      const pos = PILOT_POSITIONS[jp]!;
      const pr = pilots.re[jp]!;
      const pi = pilots.im[jp]!;
      const zr = zRe[pos]!;
      const zi = zIm[pos]!;
      // d = Z · conj(P)
      dTheta[jp] = Math.atan2(zi * pr - zr * pi, zr * pr + zi * pi);
    }
    const unwrapped = new Float64Array(P);
    unwrapped[0] = dTheta[0]!;
    for (let jp = 1; jp < P; jp++) {
      unwrapped[jp] =
        unwrapped[jp - 1]! + principalAngle(dTheta[jp]! - dTheta[jp - 1]!);
    }
    let posMean = 0;
    let thetaMean = 0;
    for (let jp = 0; jp < P; jp++) {
      posMean += PILOT_POSITIONS[jp]!;
      thetaMean += unwrapped[jp]!;
    }
    posMean /= P;
    thetaMean /= P;
    let num = 0;
    let den = 0;
    for (let jp = 0; jp < P; jp++) {
      const dp = PILOT_POSITIONS[jp]! - posMean;
      num += dp * (unwrapped[jp]! - thetaMean);
      den += dp * dp;
    }
    const slope = num / den;
    const intercept = thetaMean - slope * posMean;

    if (bytes !== null) {
      const byteBase = s * BYTES_PER_SYMBOL;
      for (let jb = 0; jb < DATA_POSITIONS.length; jb++) {
        const pos = DATA_POSITIONS[jb]!;
        const phase = intercept + slope * pos;
        const cp = Math.cos(phase);
        const sp = Math.sin(phase);
        const zr = zRe[pos]!;
        const zi = zIm[pos]!;
        // Z' = Z · exp(-j·phase)
        const i = zr * cp + zi * sp;
        const q = zi * cp - zr * sp;
        const bitA = q < 0 ? 1 : 0;
        const bitB = i < 0 ? 1 : 0;
        const pair = jb & 3;
        const idx = byteBase + (jb >> 2);
        bytes[idx] = bytes[idx]! | (bitA << (7 - 2 * pair)) | (bitB << (6 - 2 * pair));
      }
    }

    return { rot0: cfoPhase + intercept, slope };
  }

  /**
   * Decision-directed channel refinement.
   *
   * The two training symbols give a noisy per-bin channel estimate. Every data
   * symbol also observes every data bin, and the pilots observe the pilot bins
   * exactly. Given the pass-1 hard decisions and the per-symbol phase model, we
   * can form 64 channel observations per bin and average them. This is worth
   * roughly 1.5–2 dB at low SNR, bringing the receiver close to the
   * hard-decision RS(255,191) limit.
   */
  private refineChannel(
    frame: Float32Array,
    dataStart0: number,
    decisions: Uint8Array,
    rot0: Float64Array,
    slopes: Float64Array,
  ): { hRe: Float64Array; hIm: Float64Array } {
    const n = DATA_SYMBOLS;
    const estRe = new Float64Array(BINS_COUNT * n);
    const estIm = new Float64Array(BINS_COUNT * n);

    for (let s = 0; s < n; s++) {
      const y = this.dsp.spectrumAt(frame, dataStart0 + s * SYM + CP);
      const pilots = this.dsp.pilotBins(s);
      const byteBase = s * BYTES_PER_SYMBOL;
      for (let pos = 0; pos < BINS_COUNT; pos++) {
        let xr: number;
        let xi: number;
        const jp = PILOT_INDEX_OF_POS[pos]!;
        if (jp >= 0) {
          xr = pilots.re[jp]!;
          xi = pilots.im[jp]!;
        } else {
          const jb = DATA_INDEX_OF_POS[pos]!;
          const byte = decisions[byteBase + (jb >> 2)]!;
          const pair = jb & 3;
          const bitA = (byte >> (7 - 2 * pair)) & 1;
          const bitB = (byte >> (6 - 2 * pair)) & 1;
          const point = qpskPoint(bitA, bitB);
          xr = point[0];
          xi = point[1];
        }

        // H = Y / X; |X|² = 1/2 for QPSK and 1 for BPSK, so normalise by 2.
        const yr = y.re[pos]!;
        const yi = y.im[pos]!;
        const cr = 2 * (yr * xr + yi * xi);
        const ci = 2 * (yi * xr - yr * xi);
        // Undo the phase rotation applied during pass 1.
        const th = rot0[s]! + slopes[s]! * pos;
        const c = Math.cos(th);
        const sn = Math.sin(th);
        estRe[pos * n + s] = cr * c + ci * sn;
        estIm[pos * n + s] = ci * c - cr * sn;
      }
    }

    const hRe = new Float64Array(BINS_COUNT);
    const hIm = new Float64Array(BINS_COUNT);
    for (let pos = 0; pos < BINS_COUNT; pos++) {
      const isPilot = PILOT_INDEX_OF_POS[pos]! >= 0;
      if (isPilot) {
        let sr = 0;
        let si = 0;
        for (let s = 0; s < n; s++) {
          sr += estRe[pos * n + s]!;
          si += estIm[pos * n + s]!;
        }
        hRe[pos] = sr / n;
        hIm[pos] = si / n;
      } else {
        const [r, i] = trimmedMean(estRe, estIm, pos * n, n, 0.75);
        hRe[pos] = r;
        hIm[pos] = i;
      }
    }
    return { hRe, hIm };
  }

  /**
   * Decode one frame. `frame[0]` must be the chirp onset. Throws a descriptive
   * Error when synchronisation or RS decoding fails.
   *
   * Two demodulation passes are used: the first produces hard decisions from the
   * training-based channel estimate; those decisions refine the channel at every
   * bin; the second pass decodes with the refined estimate.
   */
  decodeFrame(frame: Float32Array): Uint8Array {
    // --- 1. Fine timing from the training waveform. ------------------------
    const align = this.fineAlign(frame);
    if (align.score < TRAINING_THRESHOLD) {
      throw new Error(`training-sync score ${align.score.toFixed(3)}`);
    }
    const offset = align.offset;

    // --- 2. Initial channel estimate + common CFO from the two training symbols.
    const y1 = this.dsp.spectrumAt(frame, offset + CP);
    const y2 = this.dsp.spectrumAt(frame, offset + SYM + CP);
    const train = this.dsp.trainingBins();
    const h0Re = new Float64Array(BINS_COUNT);
    const h0Im = new Float64Array(BINS_COUNT);
    let cfoRe = 0;
    let cfoIm = 0;
    for (let j = 0; j < BINS_COUNT; j++) {
      const x = train.re[j]!; // ±1 BPSK
      const r1 = y1.re[j]!;
      const i1 = y1.im[j]!;
      const r2 = y2.re[j]!;
      const i2 = y2.im[j]!;
      // H = Y/X, X real ±1.
      h0Re[j] = 0.5 * (r1 + r2) * x;
      h0Im[j] = 0.5 * (i1 + i2) * x;
      // Σ Y2·conj(Y1) → phase advance of one symbol.
      cfoRe += r2 * r1 + i2 * i1;
      cfoIm += i2 * r1 - r2 * i1;
    }
    // Phase per symbol caused by carrier offset. The two training symbols are
    // identical, so this is a direct lag-SYM estimate.
    const dphi = Math.atan2(cfoIm, cfoRe);

    // `offset` is the start of the first training symbol's CP. Data symbols
    // begin two symbol periods later; DATA_OFFSET is measured from the chirp
    // onset, so subtract the training offset before applying it.
    const dataStart0 = offset + (DATA_OFFSET - TRAIN_OFFSET);
    const zRe = new Float64Array(BINS_COUNT);
    const zIm = new Float64Array(BINS_COUNT);

    // --- 3. Pass 1: hard decisions with the training channel estimate. -----
    const decisions = new Uint8Array(CODED_BYTES);
    const rot0 = new Float64Array(DATA_SYMBOLS);
    const slopes = new Float64Array(DATA_SYMBOLS);
    for (let s = 0; s < DATA_SYMBOLS; s++) {
      const model = this.processSymbol(
        frame, dataStart0, h0Re, h0Im, s, dphi, decisions, zRe, zIm,
      );
      rot0[s] = model.rot0;
      slopes[s] = model.slope;
    }

    // --- 4. Refine the channel using all 64 symbols, then decode again. ----
    const refined = this.refineChannel(frame, dataStart0, decisions, rot0, slopes);
    const bytes = new Uint8Array(CODED_BYTES);
    for (let s = 0; s < DATA_SYMBOLS; s++) {
      this.processSymbol(
        frame, dataStart0, refined.hRe, refined.hIm, s, dphi, bytes, zRe, zIm,
      );
    }

    // --- 5. Deinterleave and RS decode. ------------------------------------
    const block = deinterleave(bytes);
    return rsDecode(block.subarray(0, RS_CODED_BYTES));
  }
}

/**
 * Average the 64 per-symbol channel observations of one bin, discarding the
 * farthest 25% (wrong QPSK decisions produce 90°/180° outliers).
 */
function trimmedMean(
  re: Float64Array,
  im: Float64Array,
  off: number,
  n: number,
  keepFrac: number,
): [number, number] {
  let mR = 0;
  let mI = 0;
  for (let i = 0; i < n; i++) {
    mR += re[off + i]!;
    mI += im[off + i]!;
  }
  mR /= n;
  mI /= n;
  const dist = new Float64Array(n);
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < n; i++) {
    const dr = re[off + i]! - mR;
    const di = im[off + i]! - mI;
    dist[i] = dr * dr + di * di;
  }
  order.sort((a, b) => dist[a]! - dist[b]!);
  const keep = Math.max(1, Math.floor(n * keepFrac));
  let sR = 0;
  let sI = 0;
  for (let t = 0; t < keep; t++) {
    const i = order[t]!;
    sR += re[off + i]!;
    sI += im[off + i]!;
  }
  return [sR / keep, sI / keep];
}

// ---------------------------------------------------------------------------
// Streaming receiver.
// ---------------------------------------------------------------------------

export interface PacketReceiverOptions {
  onPacket: (payload: Uint8Array) => void;
  onFrameError?: (reason: string) => void;
  /** Band to monitor; defaults to the standard 16–19 kHz band. */
  band?: BandId;
}

export interface ReceiverStats {
  framesSeen: number;
  framesDecoded: number;
  framesFailed: number;
  bufferedSamples: number;
}

/** Growable, head/tail sample buffer. Compaction keeps memory bounded. */
export class PacketReceiver {
  readonly band: BandId;
  private readonly demod: Demodulator;
  private readonly onPacket: (payload: Uint8Array) => void;
  private readonly onFrameError?: (reason: string) => void;

  private buf: Float32Array = new Float32Array(SCAN_WINDOW * 2);
  private head = 0;
  private tail = 0;
  private candidate: number | null = null;

  private framesSeen = 0;
  private framesDecoded = 0;
  private framesFailed = 0;

  constructor(opts: PacketReceiverOptions) {
    this.band = opts.band ?? DEFAULT_BAND_ID;
    this.demod = new Demodulator(this.band);
    this.onPacket = opts.onPacket;
    this.onFrameError = opts.onFrameError;
  }

  get stats(): ReceiverStats {
    return {
      framesSeen: this.framesSeen,
      framesDecoded: this.framesDecoded,
      framesFailed: this.framesFailed,
      bufferedSamples: this.tail - this.head,
    };
  }

  reset(): void {
    this.head = 0;
    this.tail = 0;
    this.candidate = null;
    this.framesSeen = 0;
    this.framesDecoded = 0;
    this.framesFailed = 0;
  }

  push(samples: Float32Array): void {
    let off = 0;
    while (off < samples.length) {
      if (this.tail >= this.buf.length) this.ensureRoom(1);
      const room = this.buf.length - this.tail;
      const take = Math.min(room, samples.length - off);
      this.buf.set(samples.subarray(off, off + take), this.tail);
      this.tail += take;
      off += take;
      this.process();
    }
  }

  private process(): void {
    for (;;) {
      if (this.candidate !== null) {
        const p = this.candidate;
        const available = this.tail - this.head;
        if (available < p + MIN_AFTER_CHIRP) return;

        const frameLen = Math.min(FRAME_AFTER_CHIRP, available - p);
        const frame = this.buf.subarray(this.head + p, this.head + p + frameLen);
        this.framesSeen++;
        try {
          const payload = this.demod.decodeFrame(frame);
          this.framesDecoded++;
          this.candidate = null;
          this.head = Math.min(this.tail, this.head + p + FRAME_AFTER_CHIRP);
          this.onPacket(payload);
        } catch (err) {
          this.framesFailed++;
          this.candidate = null;
          // Skip the chirp itself; the rest of the buffer may contain a real
          // frame after a false acquisition.
          this.head += p + CHIRP_SAMPLES;
          const reason = err instanceof Error ? err.message : String(err);
          this.onFrameError?.(reason);
        }
        continue;
      }

      const available = this.tail - this.head;
      if (available < SCAN_WINDOW) {
        if (this.head > 0 && this.head === this.tail) {
          this.head = 0;
          this.tail = 0;
        }
        return;
      }

      const block = this.buf.subarray(this.head, this.head + SCAN_WINDOW);
      const hit = this.demod.detectChirp(block);
      if (hit === null) {
        // Advance with one chirp-length of overlap so no onset is missed at
        // the window boundary.
        this.head += SCAN_WINDOW - CHIRP_SAMPLES;
        continue;
      }
      this.candidate = hit.position;
    }
  }

  private ensureRoom(need: number): void {
    if (this.tail + need <= this.buf.length) return;
    if (this.head > 0) {
      this.buf.copyWithin(0, this.head, this.tail);
      this.tail -= this.head;
      this.head = 0;
    }
    if (this.tail + need <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.tail + need) cap *= 2;
    const next = new Float32Array(cap);
    next.set(this.buf.subarray(0, this.tail));
    this.buf = next;
  }
}
