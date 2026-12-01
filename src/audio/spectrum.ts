/**
 * Pure ultrasonic spectrum, SNR & hardware self-check analyzer.
 * Consumes `AnalyserNode.getFloatFrequencyData()` dBFS bins (typically `fftSize = 4096`)
 * to render live 18–22 kHz telemetry and detect OS voice-processing low-pass filters
 * (such as iOS Safari VPIO or macOS Voice Isolation).
 */

export const ULTRASONIC_DISPLAY_MIN_HZ = 18_000;
export const ULTRASONIC_DISPLAY_MAX_HZ = 22_000;
export const VOICE_REFERENCE_MIN_HZ = 300;
export const VOICE_REFERENCE_MAX_HZ = 3_400;
export const MIN_ULTRASONIC_SAMPLE_RATE = 44_100;

export type HardwareSelfCheckStatus =
  | "ok"
  | "low-sample-rate"
  | "high-freq-filtered"
  | "silent-mic";

export interface UltrasonicSpectrumSnapshot {
  readonly sampleRate: number;
  readonly minHz: number;
  readonly maxHz: number;
  /** dBFS magnitudes across the `[18 kHz, 22 kHz]` display window. */
  readonly binsDb: Float32Array;
  /** Frequency of each bin in `binsDb` (same length). */
  readonly freqsHz: Float32Array;
  /** Frequency of the strongest ultrasonic peak in Hz. */
  readonly peakFreqHz: number;
  /** Peak ultrasonic bin level in dBFS. */
  readonly peakDb: number;
  /** Median ultrasonic noise floor in dBFS. */
  readonly noiseFloorDb: number;
  /** Peak-over-noise-floor SNR in dB (`>= 0`). */
  readonly snrDb: number;
  /** Average voice-band (300–3400 Hz) level in dBFS for roll-off comparison. */
  readonly voiceBandAvgDb: number;
}

export interface HardwareDiagnosis {
  readonly status: HardwareSelfCheckStatus;
  readonly summary: string;
  readonly suggestOptical: boolean;
  readonly ultrasonicFloorDb: number;
  readonly voiceBandDb: number;
  readonly snrDb: number;
}

function clampDb(value: number): number {
  if (!Number.isFinite(value)) return -140;
  return Math.max(-140, Math.min(0, value));
}

function medianOf(values: Float32Array): number {
  if (values.length === 0) return -140;
  const sorted = Float32Array.from(values).sort();
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Analyze a single `AnalyserNode.getFloatFrequencyData()` snapshot across
 * the ultrasonic display band (`18–22 kHz`) and the voice reference band (`300–3400 Hz`).
 */
export function analyzeUltrasonicSpectrum(
  freqDataDb: Float32Array,
  sampleRate: number,
  minHz = ULTRASONIC_DISPLAY_MIN_HZ,
  maxHz = ULTRASONIC_DISPLAY_MAX_HZ,
): UltrasonicSpectrumSnapshot {
  if (freqDataDb.length === 0 || sampleRate <= 0) {
    return {
      sampleRate,
      minHz,
      maxHz,
      binsDb: new Float32Array(0),
      freqsHz: new Float32Array(0),
      peakFreqHz: 0,
      peakDb: -140,
      noiseFloorDb: -140,
      snrDb: 0,
      voiceBandAvgDb: -140,
    };
  }

  const fftSize = freqDataDb.length * 2;
  const binHz = sampleRate / fftSize;
  const nyquist = sampleRate / 2;
  const effMaxHz = Math.min(maxHz, nyquist);
  const startBin = Math.max(1, Math.ceil(minHz / binHz));
  const endBin = Math.min(freqDataDb.length - 1, Math.floor(effMaxHz / binHz));

  const count = Math.max(0, endBin - startBin + 1);
  const binsDb = new Float32Array(count);
  const freqsHz = new Float32Array(count);

  let peakDb = -140;
  let peakFreqHz = minHz;

  for (let i = 0; i < count; i++) {
    const bin = startBin + i;
    const db = clampDb(freqDataDb[bin]!);
    const hz = bin * binHz;
    binsDb[i] = db;
    freqsHz[i] = hz;
    if (db > peakDb) {
      peakDb = db;
      peakFreqHz = hz;
    }
  }

  const noiseFloorDb = medianOf(binsDb);
  const snrDb = Math.max(0, peakDb - noiseFloorDb);

  // Voice reference band (300–3400 Hz) to detect OS voice-processing low-pass rolloff.
  const voiceStart = Math.max(1, Math.ceil(VOICE_REFERENCE_MIN_HZ / binHz));
  const voiceEnd = Math.min(freqDataDb.length - 1, Math.floor(VOICE_REFERENCE_MAX_HZ / binHz));
  let voiceSum = 0;
  let voiceCount = 0;
  for (let b = voiceStart; b <= voiceEnd; b++) {
    voiceSum += clampDb(freqDataDb[b]!);
    voiceCount += 1;
  }
  const voiceBandAvgDb = voiceCount > 0 ? voiceSum / voiceCount : -140;

  return {
    sampleRate,
    minHz,
    maxHz: effMaxHz,
    binsDb,
    freqsHz,
    peakFreqHz,
    peakDb,
    noiseFloorDb,
    snrDb,
    voiceBandAvgDb,
  };
}

/**
 * Diagnose microphone ultrasonic readiness over a short (~2 s) sequence of spectrum snapshots.
 * Detects:
 * 1. Sample rate too low (`< 44.1 kHz`) — ultrasonic band above Nyquist.
 * 2. Silent/muted microphone (both voice & ultrasonic bands dead `<= -118 dBFS`).
 * 3. OS high-frequency low-pass filtering (voice band alive `> -95 dBFS`, while
 *    18–22 kHz is flatlined `<= -112 dBFS` or dropped `> 42 dB` below voice band —
 *    classic signature of iOS Safari VPIO or macOS Voice Isolation).
 */
export function diagnoseUltrasonicHardware(
  snapshots: readonly UltrasonicSpectrumSnapshot[],
  sampleRate: number,
): HardwareDiagnosis {
  if (!Number.isFinite(sampleRate) || sampleRate < MIN_ULTRASONIC_SAMPLE_RATE) {
    return {
      status: "low-sample-rate",
      summary: `麦克风采样率仅 ${Math.round(sampleRate || 0)} Hz（需 ≥ 44.1 kHz），无法接收 18.5 kHz 以上超声波，建议使用光码传输。`,
      suggestOptical: true,
      ultrasonicFloorDb: -140,
      voiceBandDb: -140,
      snrDb: 0,
    };
  }

  if (snapshots.length === 0) {
    return {
      status: "silent-mic",
      summary: "尚未采集到麦克风频谱数据，请检查麦克风权限或输入设备。",
      suggestOptical: false,
      ultrasonicFloorDb: -140,
      voiceBandDb: -140,
      snrDb: 0,
    };
  }

  let floorSum = 0;
  let voiceSum = 0;
  let maxSnr = 0;
  let maxPeak = -140;

  for (const snap of snapshots) {
    floorSum += snap.noiseFloorDb;
    voiceSum += snap.voiceBandAvgDb;
    if (snap.snrDb > maxSnr) maxSnr = snap.snrDb;
    if (snap.peakDb > maxPeak) maxPeak = snap.peakDb;
  }

  const avgFloorDb = floorSum / snapshots.length;
  const avgVoiceDb = voiceSum / snapshots.length;

  if (avgVoiceDb <= -118 && maxPeak <= -118) {
    return {
      status: "silent-mic",
      summary: "麦克风输入接近完全静音，请检查是否被硬件静音、蓝牙路由占用或权限受限。",
      suggestOptical: false,
      ultrasonicFloorDb: avgFloorDb,
      voiceBandDb: avgVoiceDb,
      snrDb: maxSnr,
    };
  }

  const dropDb = avgVoiceDb - avgFloorDb;
  if (avgVoiceDb > -95 && (maxPeak <= -112 || (avgFloorDb <= -108 && dropDb >= 42 && maxSnr < 8))) {
    return {
      status: "high-freq-filtered",
      summary:
        "检测到 18–22 kHz 高频被系统滤波衰减（可能是 macOS「语音突显」或 iOS Safari 语音处理）。请切换麦克风为「标准模式」，或直接使用光码传输。",
      suggestOptical: true,
      ultrasonicFloorDb: avgFloorDb,
      voiceBandDb: avgVoiceDb,
      snrDb: maxSnr,
    };
  }

  return {
    status: "ok",
    summary: `麦克风就绪（${Math.round(sampleRate)} Hz），18–22 kHz 超声波通道正常。`,
    suggestOptical: false,
    ultrasonicFloorDb: avgFloorDb,
    voiceBandDb: avgVoiceDb,
    snrDb: maxSnr,
  };
}
