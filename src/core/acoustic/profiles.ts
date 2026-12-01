import type { GGWaveProtocolKey } from "@vpalmisano/ggwave";
import type { AcousticProfileId } from "../protocol/types";

/** Internal ggwave DSP sample rate (ggwave resamples 44.1/48 kHz I/O around this). */
export const GGWAVE_INTERNAL_SAMPLE_RATE = 48_000;
/** FFT frame size used by ggwave (bin spacing = 48000 / 1024 = 46.875 Hz). */
export const GGWAVE_SAMPLES_PER_FRAME = 1024;
/** Frequency spacing per FFT bin in Hz. */
export const GGWAVE_BIN_HZ = GGWAVE_INTERNAL_SAMPLE_RATE / GGWAVE_SAMPLES_PER_FRAME;
/** Minimum and maximum safe ultrasonic drive volume (ggwave scale 0..100). */
export const MIN_SAFE_VOLUME = 5;
export const MAX_SAFE_VOLUME = 25;
/** Default audible cutoff verified by the inaudibility spectral leakage gate. */
export const DEFAULT_AUDIBLE_CUTOFF_HZ = 17_500;
/** Guard offset below the lowest active tone for the Butterworth high-pass filter. */
export const HIGHPASS_GUARD_HZ = 500;

export interface AcousticProfileSpec {
  readonly id: AcousticProfileId;
  readonly label: string;
  readonly description: string;
  readonly protocolKey: GGWaveProtocolKey;
  /** Starting FFT bin index (`minHz = freqStartBin * 46.875`). */
  readonly freqStartBin: number;
  /** Number of active FSK frequency bins (`16` for MT, `32` for DT). */
  readonly binCount: number;
  /** Simultaneous active tones (`1` = mono-tone zero-IMD, `2` = dual-tone). */
  readonly simultaneousTones: 1 | 2;
  /** ggwave frames per transmitted symbol chunk (`3` = fastest, `6` = fast). */
  readonly framesPerTx: number;
  /** Bytes encoded per transmission chunk (`1` for both MT and DT). */
  readonly bytesPerTx: number;
  /** ggwave extra multiplier (`2` = mono-tone, `1` = dual-tone). */
  readonly extra: 1 | 2;
  /** Conservative default drive level (0..100) keeping speakers strictly linear. */
  readonly defaultVolume: number;
  /** 4th-order Butterworth HPF cutoff in Hz placed safely below the carrier floor. */
  readonly highPassCutoffHz: number;
}

export const ACOUSTIC_PROFILES: Readonly<Record<AcousticProfileId, AcousticProfileSpec>> = {
  "ultra-silent": {
    id: "ultra-silent",
    label: "极致静音",
    description: "单音 18.56–19.27 kHz，零互调失真，兼顾实测穿透与不可听",
    protocolKey: "GGWAVE_PROTOCOL_MT_FASTEST",
    freqStartBin: 396,
    binCount: 16,
    simultaneousTones: 1,
    framesPerTx: 3,
    bytesPerTx: 1,
    extra: 2,
    defaultVolume: 24,
    highPassCutoffHz: Math.round(396 * GGWAVE_BIN_HZ - HIGHPASS_GUARD_HZ),
  },
  "high-silent": {
    id: "high-silent",
    label: "超高频静音",
    description: "单音 19.2–20.0 kHz，专为高敏年轻听觉优化",
    protocolKey: "GGWAVE_PROTOCOL_MT_FASTEST",
    freqStartBin: 410,
    binCount: 16,
    simultaneousTones: 1,
    framesPerTx: 3,
    bytesPerTx: 1,
    extra: 2,
    defaultVolume: 18,
    highPassCutoffHz: Math.round(410 * GGWAVE_BIN_HZ - HIGHPASS_GUARD_HZ),
  },
  "fast-silent": {
    id: "fast-silent",
    label: "高速静音",
    description: "双音 18.5–20.0 kHz，速率约 2 倍，低驱动防失真",
    protocolKey: "GGWAVE_PROTOCOL_DT_FASTEST",
    freqStartBin: 395,
    binCount: 32,
    simultaneousTones: 2,
    framesPerTx: 3,
    bytesPerTx: 1,
    extra: 1,
    defaultVolume: 15,
    highPassCutoffHz: Math.round(395 * GGWAVE_BIN_HZ - HIGHPASS_GUARD_HZ),
  },
  "robust-silent": {
    id: "robust-silent",
    label: "抗噪静音",
    description: "单音 19.0–19.7 kHz，双倍积分抗环境噪声与远距衰减",
    protocolKey: "GGWAVE_PROTOCOL_MT_FAST",
    freqStartBin: 405,
    binCount: 16,
    simultaneousTones: 1,
    framesPerTx: 6,
    bytesPerTx: 1,
    extra: 2,
    defaultVolume: 18,
    highPassCutoffHz: Math.round(405 * GGWAVE_BIN_HZ - HIGHPASS_GUARD_HZ),
  },
};

export const DEFAULT_ACOUSTIC_PROFILE: AcousticProfileId = "ultra-silent";

export const ALL_ACOUSTIC_PROFILE_IDS: readonly AcousticProfileId[] = [
  "ultra-silent",
  "high-silent",
  "fast-silent",
  "robust-silent",
];

/** Look up an acoustic profile specification by ID. */
export function getAcousticProfile(id: AcousticProfileId): AcousticProfileSpec {
  return ACOUSTIC_PROFILES[id];
}

/**
 * Clamp drive volume to the speaker-linear ultrasonic range `[5, 25]`.
 * Driving consumer micro-speakers above 25–50 triggers amplifier/cone
 * nonlinearity and audible intermodulation difference tones.
 */
export function clampSafeVolume(volume: number, fallback = 18): number {
  if (!Number.isFinite(volume)) {
    return Math.min(MAX_SAFE_VOLUME, Math.max(MIN_SAFE_VOLUME, Math.round(fallback)));
  }
  return Math.min(MAX_SAFE_VOLUME, Math.max(MIN_SAFE_VOLUME, Math.round(volume)));
}

/** Exact active carrier frequency range in Hz for a profile. */
export function profileBandwidthHz(profile: AcousticProfileSpec): {
  minHz: number;
  maxHz: number;
  spanHz: number;
} {
  const minHz = profile.freqStartBin * GGWAVE_BIN_HZ;
  const maxHz = (profile.freqStartBin + profile.binCount - 1) * GGWAVE_BIN_HZ;
  return {
    minHz,
    maxHz,
    spanHz: maxHz - minHz,
  };
}

/** Exact ggwave Reed-Solomon parity byte count for a given fixed payload length. */
export function ggwaveEccBytes(payloadBytes: number): number {
  if (payloadBytes <= 0) return 0;
  return payloadBytes < 4 ? 2 : Math.max(4, 2 * Math.floor(payloadBytes / 5));
}

/**
 * Exact fixed-length acoustic transmission duration in seconds (matching C++ ggwave
 * fixed-length mode where start/end markers are omitted).
 */
export function estimateDurationSec(
  profile: AcousticProfileSpec,
  frameBytes: number,
  frameCount = 1,
  gapSec = 0.3,
): number {
  if (frameBytes <= 0 || frameCount <= 0) return 0;
  const totalBytes = frameBytes + ggwaveEccBytes(frameBytes);
  const totalFrames =
    profile.extra * Math.ceil(totalBytes / profile.bytesPerTx) * profile.framesPerTx;
  const perFrameSec = (totalFrames * GGWAVE_SAMPLES_PER_FRAME) / GGWAVE_INTERNAL_SAMPLE_RATE;
  const gaps = Math.max(0, frameCount - 1) * Math.max(0, gapSec);
  return perFrameSec * frameCount + gaps;
}
