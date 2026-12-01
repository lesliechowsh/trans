import type { GGWaveModule, GGWaveProtocolKey } from "@vpalmisano/ggwave";
import type { AcousticProfileId } from "../protocol/types";
import {
  DEFAULT_FADE_MS,
  DEFAULT_LINEAR_CEILING,
  UltrasonicRxFilter,
  conditionUltrasonicTx,
} from "./conditioning";
import {
  AcousticPartReassembler,
  MAX_FRAME_PARTS,
  SHORT_FRAME_BYTES,
  STD_FRAME_BYTES,
  decodeAcousticFrame,
  encodeAcousticFrame,
  type AcousticFrameInput,
  type DecodedAcousticFrame,
} from "./framing";
import { loadGGWave } from "./ggwave-loader";
import {
  ALL_ACOUSTIC_PROFILE_IDS,
  DEFAULT_ACOUSTIC_PROFILE,
  GGWAVE_INTERNAL_SAMPLE_RATE,
  clampSafeVolume,
  getAcousticProfile,
  type AcousticProfileSpec,
} from "./profiles";

/**
 * Minimum samples per `ggwave.decode()` call.
 * Empirically verified on `@vpalmisano/ggwave@0.4.3-2`: 48 kHz works at 1024,
 * while 44.1 kHz internal resampling requires >= 4096 samples per chunk.
 */
export const MIN_RX_CHUNK_SAMPLES = 4096;
/** Minimum supported hardware audio sample rate for ultrasonic transfer. */
export const MIN_SUPPORTED_SAMPLE_RATE = 44_100;
/** Maximum supported hardware audio sample rate. */
export const MAX_SUPPORTED_SAMPLE_RATE = 96_000;
/** Deduplication window in seconds to suppress adjacent fixed-frame sliding-window duplicates. */
const DEDUP_WINDOW_SEC = 0.5;
/** Short silent separation between consecutive 64 B fragments of a multi-part frame. */
const PART_GAP_SEC = 0.12;

const ALL_GGWAVE_PROTOCOL_KEYS: readonly GGWaveProtocolKey[] = [
  "GGWAVE_PROTOCOL_AUDIBLE_NORMAL",
  "GGWAVE_PROTOCOL_AUDIBLE_FAST",
  "GGWAVE_PROTOCOL_AUDIBLE_FASTEST",
  "GGWAVE_PROTOCOL_ULTRASOUND_NORMAL",
  "GGWAVE_PROTOCOL_ULTRASOUND_FAST",
  "GGWAVE_PROTOCOL_ULTRASOUND_FASTEST",
  "GGWAVE_PROTOCOL_DT_NORMAL",
  "GGWAVE_PROTOCOL_DT_FAST",
  "GGWAVE_PROTOCOL_DT_FASTEST",
  "GGWAVE_PROTOCOL_MT_NORMAL",
  "GGWAVE_PROTOCOL_MT_FAST",
  "GGWAVE_PROTOCOL_MT_FASTEST",
  "GGWAVE_PROTOCOL_CUSTOM_0",
  "GGWAVE_PROTOCOL_CUSTOM_1",
  "GGWAVE_PROTOCOL_CUSTOM_2",
  "GGWAVE_PROTOCOL_CUSTOM_3",
  "GGWAVE_PROTOCOL_CUSTOM_4",
  "GGWAVE_PROTOCOL_CUSTOM_5",
  "GGWAVE_PROTOCOL_CUSTOM_6",
  "GGWAVE_PROTOCOL_CUSTOM_7",
  "GGWAVE_PROTOCOL_CUSTOM_8",
  "GGWAVE_PROTOCOL_CUSTOM_9",
];

function assertSupportedSampleRate(sampleRate: number): number {
  const rounded = Math.round(sampleRate);
  if (
    !Number.isFinite(sampleRate) ||
    rounded < MIN_SUPPORTED_SAMPLE_RATE ||
    rounded > MAX_SUPPORTED_SAMPLE_RATE
  ) {
    throw new RangeError(
      `Unsupported ultrasonic sample rate ${sampleRate} Hz (expected ${MIN_SUPPORTED_SAMPLE_RATE}..${MAX_SUPPORTED_SAMPLE_RATE} Hz)`,
    );
  }
  return rounded;
}

/**
 * Configure global ggwave protocol tables BEFORE `ggwave.init(params)`,
 * because `GGWave::prepare()` clones the global table at init time.
 */
function configureProtocols(
  mod: GGWaveModule,
  direction: "tx" | "rx",
  profiles: readonly AcousticProfileSpec[],
): void {
  const toggle =
    direction === "tx"
      ? (key: GGWaveProtocolKey, state: number) =>
          mod.txToggleProtocol(mod.ProtocolId[key], state)
      : (key: GGWaveProtocolKey, state: number) =>
          mod.rxToggleProtocol(mod.ProtocolId[key], state);

  const setFreqStart =
    direction === "tx"
      ? (key: GGWaveProtocolKey, bin: number) =>
          mod.txProtocolSetFreqStart(mod.ProtocolId[key], bin)
      : (key: GGWaveProtocolKey, bin: number) =>
          mod.rxProtocolSetFreqStart(mod.ProtocolId[key], bin);

  for (const key of ALL_GGWAVE_PROTOCOL_KEYS) {
    toggle(key, 0);
  }
  for (const profile of profiles) {
    toggle(profile.protocolKey, 1);
    setFreqStart(profile.protocolKey, profile.freqStartBin);
  }
}

function copyEmbindBytes(view: Int8Array | Uint8Array): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface UltrasonicTransmitterOptions {
  readonly profile?: AcousticProfileId;
  readonly sampleRate?: number;
  readonly volume?: number;
  readonly fadeMs?: number;
  readonly ceiling?: number;
  readonly ggwave?: GGWaveModule;
}

export interface UltrasonicEncodeOverrides {
  readonly profile?: AcousticProfileId;
  readonly volume?: number;
}

/**
 * Truly-inaudible ultrasonic transmitter built on `@vpalmisano/ggwave` (C++ 0.4.3 WASM).
 * Uses ephemeral ggwave instances (`init` → `encode` → `free`) so TX never consumes
 * permanent slots out of ggwave's 4-instance pool, and passes every waveform through
 * Hann burst enveloping + zero-phase 4th-order Butterworth HPF + linear ceiling.
 */
export class UltrasonicTransmitter {
  private readonly mod: GGWaveModule;
  readonly sampleRate: number;
  readonly defaultProfile: AcousticProfileId;
  readonly defaultVolume?: number;
  readonly fadeMs: number;
  readonly ceiling: number;

  private constructor(mod: GGWaveModule, options: UltrasonicTransmitterOptions) {
    this.mod = mod;
    this.sampleRate = assertSupportedSampleRate(options.sampleRate ?? GGWAVE_INTERNAL_SAMPLE_RATE);
    this.defaultProfile = options.profile ?? DEFAULT_ACOUSTIC_PROFILE;
    this.defaultVolume = options.volume;
    this.fadeMs = options.fadeMs ?? DEFAULT_FADE_MS;
    this.ceiling = options.ceiling ?? DEFAULT_LINEAR_CEILING;
  }

  static async create(options: UltrasonicTransmitterOptions = {}): Promise<UltrasonicTransmitter> {
    const mod = options.ggwave ?? (await loadGGWave());
    return new UltrasonicTransmitter(mod, options);
  }

  /**
   * Encode a pre-framed fixed-length byte block (`<= 64 B` single wire frame, or
   * concatenated `2×64 B` multi-part frames) into conditioned Float32 PCM.
   */
  encodeRawFrame(frameBytes: Uint8Array, overrides: UltrasonicEncodeOverrides = {}): Float32Array {
    const maxWireBytes = STD_FRAME_BYTES * MAX_FRAME_PARTS;
    if (
      frameBytes.length === 0 ||
      frameBytes.length > maxWireBytes ||
      (frameBytes.length > STD_FRAME_BYTES && frameBytes.length % STD_FRAME_BYTES !== 0)
    ) {
      throw new RangeError(
        `Fixed ultrasonic frame length ${frameBytes.length} must be in [1, ${STD_FRAME_BYTES}] or a multiple of ${STD_FRAME_BYTES} up to ${maxWireBytes}`,
      );
    }

    const profile = getAcousticProfile(overrides.profile ?? this.defaultProfile);
    const volume = clampSafeVolume(
      overrides.volume ?? this.defaultVolume ?? profile.defaultVolume,
      profile.defaultVolume,
    );

    if (frameBytes.length <= STD_FRAME_BYTES) {
      return this.encodeSingleWireFrame(frameBytes, profile, volume);
    }

    const partCount = frameBytes.length / STD_FRAME_BYTES;
    const chunks: Float32Array[] = [];
    let totalSamples = 0;
    const gapSamples = Math.round(PART_GAP_SEC * this.sampleRate);

    for (let i = 0; i < partCount; i++) {
      const slice = frameBytes.subarray(i * STD_FRAME_BYTES, (i + 1) * STD_FRAME_BYTES);
      const pcm = this.encodeSingleWireFrame(slice, profile, volume);
      chunks.push(pcm);
      totalSamples += pcm.length;
    }
    totalSamples += gapSamples * (partCount - 1);

    const out = new Float32Array(totalSamples);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i]!, offset);
      offset += chunks[i]!.length + gapSamples;
    }
    return out;
  }

  private encodeSingleWireFrame(
    wireBytes: Uint8Array,
    profile: AcousticProfileSpec,
    volume: number,
  ): Float32Array {
    configureProtocols(this.mod, "tx", [profile]);

    const params = this.mod.getDefaultParameters();
    params.payloadLength = wireBytes.length;
    params.sampleRateInp = this.sampleRate;
    params.sampleRateOut = this.sampleRate;
    params.sampleFormatInp = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    params.sampleFormatOut = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    params.operatingMode =
      this.mod.GGWAVE_OPERATING_MODE_TX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS;

    const instance = this.mod.init(params);
    if (instance < 0) {
      throw new Error("ggwave 实例槽位已满（最多同时 4 个实例），无法编码声波帧。");
    }

    let rawPcm: Float32Array;
    try {
      const encoded = this.mod.encode(
        instance,
        wireBytes,
        this.mod.ProtocolId[profile.protocolKey],
        volume,
      );
      const copied = copyEmbindBytes(encoded);
      rawPcm = new Float32Array(copied.buffer, copied.byteOffset, copied.byteLength >>> 2);
    } finally {
      this.mod.free(instance);
    }

    return conditionUltrasonicTx(
      rawPcm,
      this.sampleRate,
      profile.highPassCutoffHz,
      this.fadeMs,
      this.ceiling,
    );
  }

  /** Frame and modulate a single-frame burst or RaptorQ fountain droplet. */
  encodeFrame(input: AcousticFrameInput, overrides: UltrasonicEncodeOverrides = {}): Float32Array {
    return this.encodeRawFrame(encodeAcousticFrame(input), overrides);
  }

  /**
   * Build a finite repeat burst (default 2 repeats with 300 ms silent gap)
   * suitable for hands-free short clipboard transfers without infinite looping.
   */
  encodeBurst(
    input: AcousticFrameInput,
    repeats = 2,
    gapSec = 0.3,
    overrides: UltrasonicEncodeOverrides = {},
  ): Float32Array {
    const count = Math.max(1, Math.round(repeats));
    const single = this.encodeFrame(input, overrides);
    if (count === 1) return single;

    const gapSamples = Math.max(0, Math.round(gapSec * this.sampleRate));
    const totalSamples = single.length * count + gapSamples * (count - 1);
    const out = new Float32Array(totalSamples);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      out.set(single, offset);
      offset += single.length + gapSamples;
    }
    return out;
  }
}

export interface UltrasonicReceiverOptions {
  readonly sampleRate?: number;
  /**
   * Profiles to listen for simultaneously. Defaults to all 4 silent profiles,
   * packed into at most 3 ggwave instances so slot #4 remains free for loopback TX.
   */
  readonly profiles?: readonly AcousticProfileId[];
  /**
   * Fixed frame sizes to decode. Defaults to `[STD_FRAME_BYTES, SHORT_FRAME_BYTES]`
   * so all 4 profiles (including Slot 3 `high-silent`) decode 96 B SD3 envelopes out of the box.
   */
  readonly frameSizes?: readonly number[];
  readonly onFrame?: (frame: DecodedAcousticFrame) => void;
  /** Enable streaming 17.5 kHz Butterworth HPF + soft RMS AGC before decoding (default true). */
  readonly rxFilter?: boolean;
  readonly ggwave?: GGWaveModule;
}

interface DecoderSlot {
  readonly instanceId: number;
  readonly frameBytes: number;
  readonly profiles: readonly AcousticProfileSpec[];
}

/**
 * Partition requested profiles into minimal non-colliding ggwave protocol groups.
 * `ultra-silent` (MT_FASTEST@405), `robust-silent` (MT_FAST@405), and
 * `fast-silent` (DT_FASTEST@395) have distinct ProtocolIds and share ONE instance;
 * `high-silent` (MT_FASTEST@410) collides with `ultra-silent` on MT_FASTEST and
 * gets a secondary group.
 */
function partitionProfileGroups(
  profileIds: readonly AcousticProfileId[],
): AcousticProfileSpec[][] {
  const groups: AcousticProfileSpec[][] = [];
  for (const id of new Set(profileIds)) {
    const spec = getAcousticProfile(id);
    let placed = false;
    for (const group of groups) {
      const collides = group.some(
        (existing) =>
          existing.protocolKey === spec.protocolKey && existing.freqStartBin !== spec.freqStartBin,
      );
      if (!collides) {
        group.push(spec);
        placed = true;
        break;
      }
    }
    if (!placed) {
      groups.push([spec]);
    }
  }
  return groups;
}

/**
 * Multi-profile fixed-length ultrasonic receiver wrapping `@vpalmisano/ggwave`.
 * Buffers incoming PCM into `>= 4096`-sample chunks so both 44.1 kHz and 48 kHz
 * hardware decode reliably, and respects ggwave's 4-instance ceiling (using at
 * most 3 RX slots so slot #4 stays available for in-process TX loopback).
 */
export class UltrasonicReceiver {
  private readonly mod: GGWaveModule;
  private readonly slots: DecoderSlot[] = [];
  private readonly onFrame?: (frame: DecodedAcousticFrame) => void;
  readonly sampleRate: number;

  private pending = new Float32Array(0);
  private processedSamples = 0;
  private lastRaw: Uint8Array | null = null;
  private lastDecodedAtSample = -Infinity;
  private readonly partReassembler = new AcousticPartReassembler();
  private readonly rxFilter: UltrasonicRxFilter | null;
  private disposed = false;

  private constructor(mod: GGWaveModule, options: UltrasonicReceiverOptions) {
    this.mod = mod;
    this.sampleRate = assertSupportedSampleRate(options.sampleRate ?? GGWAVE_INTERNAL_SAMPLE_RATE);
    this.onFrame = options.onFrame;
    this.rxFilter =
      options.rxFilter === false ? null : new UltrasonicRxFilter({ sampleRate: this.sampleRate });

    const requestedProfiles =
      options.profiles && options.profiles.length > 0 ? options.profiles : ALL_ACOUSTIC_PROFILE_IDS;
    const requestedSizes =
      options.frameSizes && options.frameSizes.length > 0
        ? options.frameSizes
        : [STD_FRAME_BYTES, SHORT_FRAME_BYTES];

    const groups = partitionProfileGroups(requestedProfiles);
    const maxSlots = 3;

    try {
      for (const group of groups) {
        for (const frameBytes of requestedSizes) {
          if (this.slots.length >= maxSlots) break;
          configureProtocols(this.mod, "rx", group);
          const params = this.mod.getDefaultParameters();
          params.payloadLength = frameBytes;
          params.sampleRateInp = this.sampleRate;
          params.sampleRateOut = this.sampleRate;
          params.sampleFormatInp = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
          params.sampleFormatOut = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
          params.operatingMode =
            this.mod.GGWAVE_OPERATING_MODE_RX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS;

          const instanceId = this.mod.init(params);
          if (instanceId < 0) {
            throw new Error("ggwave 接收实例初始化失败（已达最大实例数限制）。");
          }
          this.slots.push({ instanceId, frameBytes, profiles: group });
        }
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  static async create(options: UltrasonicReceiverOptions = {}): Promise<UltrasonicReceiver> {
    const mod = options.ggwave ?? (await loadGGWave());
    return new UltrasonicReceiver(mod, options);
  }

  get activeSlotCount(): number {
    return this.slots.length;
  }

  /** Feed arbitrary-sized mono Float32 PCM chunks; returns any newly decoded verified frames. */
  feed(samples: Float32Array): DecodedAcousticFrame[] {
    if (this.disposed || samples.length === 0) return [];

    const combined = new Float32Array(this.pending.length + samples.length);
    combined.set(this.pending, 0);
    combined.set(samples, this.pending.length);

    const decoded: DecodedAcousticFrame[] = [];
    let offset = 0;

    while (combined.length - offset >= MIN_RX_CHUNK_SAMPLES) {
      const rawChunk = combined.subarray(offset, offset + MIN_RX_CHUNK_SAMPLES);
      const chunk = this.rxFilter ? this.rxFilter.process(rawChunk) : rawChunk;
      this.decodeChunk(chunk, decoded);
      offset += MIN_RX_CHUNK_SAMPLES;
      this.processedSamples += MIN_RX_CHUNK_SAMPLES;
    }

    this.pending = combined.slice(offset);
    return decoded;
  }

  /**
   * Flush buffered trailing samples by padding with silence so the final symbol
   * of an offline/loopback burst completes decoding.
   */
  flush(): DecodedAcousticFrame[] {
    if (this.disposed) return [];
    const padSamples = MIN_RX_CHUNK_SAMPLES * 2;
    return this.feed(new Float32Array(padSamples));
  }

  /** Release all underlying ggwave WASM instances. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const slot of this.slots) {
      this.mod.free(slot.instanceId);
    }
    this.slots.length = 0;
    this.pending = new Float32Array(0);
    this.partReassembler.reset();
    this.rxFilter?.reset();
  }

  private decodeChunk(chunk: Float32Array, out: DecodedAcousticFrame[]): void {
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const dedupSamples = Math.round(DEDUP_WINDOW_SEC * this.sampleRate);

    for (const slot of this.slots) {
      const res = this.mod.decode(slot.instanceId, bytes);
      if (res.length === 0) continue;

      const raw = copyEmbindBytes(res);
      if (
        this.lastRaw &&
        bytesEqual(this.lastRaw, raw) &&
        this.processedSamples - this.lastDecodedAtSample < dedupSamples
      ) {
        continue;
      }

      const frame = decodeAcousticFrame(raw) ?? this.partReassembler.ingest(raw);
      if (!frame) continue;

      this.lastRaw = raw;
      this.lastDecodedAtSample = this.processedSamples;
      out.push(frame);
      this.onFrame?.(frame);
    }
  }
}
