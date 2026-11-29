/** OFDM transmitter: payload bytes → one 206352-sample acoustic frame. */
import {
  CODED_BYTES,
  PHY_CAPACITY,
  RS_CODED_BYTES,
  interleave,
  rsEncode,
} from "../fec/index";
import {
  BINS_COUNT,
  BYTES_PER_SYMBOL,
  CHIRP_START,
  DATA_POSITIONS,
  DATA_SYMBOLS,
  DATA_START,
  DEFAULT_BAND_ID,
  FADE_SAMPLES,
  FRAME_SAMPLES,
  PEAK_AMPLITUDE,
  PILOT_POSITIONS,
  SYM,
  type BandId,
} from "./constants";
import { getDsp, qpskPoint } from "./dsp";

/**
 * Fraction of the frame's signal energy allocated to the chirp preamble.
 * Kept very low (0.125%): the sweep is the most tonal, audible part of the
 * transmission, and matched filtering still acquires it at 8 dB in-band SNR
 * with 20/20 seeds at this level. A fixed energy budget (rather than a fixed
 * peak) keeps the preamble's share of the frame power — and therefore its
 * share of the injected noise — independent of payload structure. Highly
 * compressible payloads (long zero runs → zero RS parity) produce high-PAPR
 * OFDM symbols; a peak-scaled chirp would then dominate the frame power and
 * cost several dB of data SNR.
 */
const CHIRP_POWER_FRACTION = 0.00125;

/**
 * Modulate exactly one frame. `payload.length` must be ≤ 1337; the remainder
 * of the 1337-byte protocol slot is zero-padded by the PHY.
 */
export function encodeFrame(
  payload: Uint8Array,
  band: BandId = DEFAULT_BAND_ID,
): Float32Array {
  if (payload.length > PHY_CAPACITY) {
    throw new RangeError(
      `encodeFrame: payload ${payload.length} > ${PHY_CAPACITY} bytes`,
    );
  }
  const dsp = getDsp(band);

  // 1. RS code, zero pad to the interleaver size, then interleave.
  const padded = new Uint8Array(PHY_CAPACITY);
  padded.set(payload);
  const coded = rsEncode(padded); // 1785 bytes
  const block = new Uint8Array(CODED_BYTES);
  block.set(coded.subarray(0, RS_CODED_BYTES));
  const interleaved = interleave(block); // 1792 bytes

  // 2. Build the frame in double precision; convert once at the end.
  const frame = new Float64Array(FRAME_SAMPLES);

  frame.set(dsp.trainingWaveform, DATA_START - 2 * SYM);
  frame.set(dsp.trainingWaveform, DATA_START - SYM);

  const re = new Float64Array(BINS_COUNT);
  const im = new Float64Array(BINS_COUNT);

  for (let s = 0; s < DATA_SYMBOLS; s++) {
    re.fill(0);
    im.fill(0);

    // Pilots: symbol-specific known QPSK, placed at band-relative positions.
    const pilots = dsp.pilotBins(s);
    for (let jp = 0; jp < PILOT_POSITIONS.length; jp++) {
      const pos = PILOT_POSITIONS[jp]!;
      re[pos] = pilots.re[jp]!;
      im[pos] = pilots.im[jp]!;
    }

    // Data: 28 bytes → 112 QPSK symbols, four bins per byte.
    const byteBase = s * BYTES_PER_SYMBOL;
    for (let jb = 0; jb < DATA_POSITIONS.length; jb++) {
      const byte = interleaved[byteBase + (jb >> 2)]!;
      const pair = jb & 3;
      const bitA = (byte >> (7 - 2 * pair)) & 1;
      const bitB = (byte >> (6 - 2 * pair)) & 1;
      const [i, q] = qpskPoint(bitA, bitB);
      re[DATA_POSITIONS[jb]!] = i;
      im[DATA_POSITIONS[jb]!] = q;
    }

    const symbol = dsp.synthesizeSymbol(re, im);
    frame.set(symbol, DATA_START + s * SYM);
  }

  // 3. Place the chirp with a fixed share of the signal energy. Matched
  // filtering is amplitude-invariant, so this is free detection margin while
  // keeping the preamble from dominating the frame's in-band power.
  let signalEnergy = 0;
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    const v = frame[i]!;
    signalEnergy += v * v;
  }
  const chirpScale = Math.sqrt(
    (CHIRP_POWER_FRACTION * signalEnergy) / dsp.chirpEnergy,
  );
  for (let i = 0; i < dsp.chirp.length; i++) {
    frame[CHIRP_START + i] = dsp.chirp[i]! * chirpScale;
  }

  // 4. Peak-normalise and apply short edge fades (the fades land in silence).
  let peak = 0;
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    const v = Math.abs(frame[i]!);
    if (v > peak) peak = v;
  }
  const scale = peak > 0 ? PEAK_AMPLITUDE / peak : 0;
  for (let i = 0; i < FRAME_SAMPLES; i++) frame[i] = frame[i]! * scale;

  const fade = Math.min(FADE_SAMPLES, FRAME_SAMPLES >> 1);
  for (let i = 0; i < fade; i++) {
    const w = 0.5 - 0.5 * Math.cos((Math.PI * i) / (fade - 1));
    frame[i] = frame[i]! * w;
    frame[FRAME_SAMPLES - 1 - i] = frame[FRAME_SAMPLES - 1 - i]! * w;
  }

  const out = new Float32Array(FRAME_SAMPLES);
  for (let i = 0; i < FRAME_SAMPLES; i++) out[i] = frame[i]!;
  return out;
}
