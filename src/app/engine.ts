/**
 * Unified SonicDrop 2.0 Session Engine.
 *
 * Coordinates:
 *  - Payload pipeline (`packPayload`, `unpackPayload`, `inspectEnvelope`, `adviseTransport`)
 *  - Truly-inaudible ultrasonic TX/RX (`acoustic.worker.ts`, `MicCapture`, `SoundPlayer`, `CompactFountainAssembler`)
 *  - High-speed visual optical TX/RX (`OpticalTransmitter`, `OpticalScanner`, `camera`, `WakeLockManager`, `FountainAssembler`)
 *  - Self-test loopbacks (`runAcousticLoopback`, `runOpticalLoopback`)
 */

import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import readerWasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
// Vendored: upstream defaults its worker loader to a jsDelivr CDN, which breaks offline PWA.
import imageCompression from "../vendor/browser-image-compression.js";
import {
  ACOUSTIC_PROFILES,
  SHORT_FRAME_BYTES,
  SHORT_MAX_PAYLOAD,
  STD_FRAME_BYTES,
  STD_SINGLE_MAX_PAYLOAD,
  UltrasonicReceiver,
  UltrasonicTransmitter,
  clampSafeVolume,
  estimateDurationSec,
  measureAudibleLeakageDb,
  type AcousticFrameInput,
  type DecodedAcousticFrame,
} from "../core/acoustic";
import {
  CompactFountainAssembler,
  FOUNTAIN_MTU,
  FountainAssembler,
  FountainMessage,
  createCompactDroplets,
  ensureRaptorQ,
} from "../core/fountain";
import {
  OPTICAL_DENSITIES,
  decodeOpticalText,
  encodeOpticalText,
  generateQrMatrix,
  renderQrMatrixToRgba,
} from "../core/optical";
import {
  ACOUSTIC_HARD_CAP_BYTES,
  PassphraseRequiredError,
  WrongPassphraseError,
  adviseTransport,
  detectTextSubkind,
  inspectEnvelope,
  packPayload,
  unpackPayload,
  type PackInput,
  type PackedPayload,
} from "../core/pipeline";
import type { DecodedPayload, PayloadKind, TextSubkind, TransportAdvice } from "../core/protocol/types";
import { MicCapture } from "../audio/capture";
import {
  SoundPlayer,
  getPlaybackSampleRate,
  playCalibrationPulse,
  primeAudio as primeAudioContext,
} from "../audio/player";
import {
  diagnoseUltrasonicHardware,
  type HardwareDiagnosis,
  type UltrasonicSpectrumSnapshot,
} from "../audio/spectrum";
import {
  OpticalScanner,
  OpticalTransmitter,
  WakeLockManager,
  listVideoDevices,
  openCamera,
  renderStaticQr,
  setTorch,
  setZoom,
  stopCamera,
  switchCamera,
  type CameraSession,
} from "../optical";
import type {
  AcousticWorkerRequest,
  AcousticWorkerResponse,
} from "../workers/acoustic.worker";
import type {
  AcousticProfileId,
  AcousticReceiveController,
  AcousticReceiveHandlers,
  AcousticSendController,
  AcousticTxProgress,
  CompressResult,
  LoopbackReport,
  OpticalDensityId,
  OpticalReceiveController,
  OpticalReceiveHandlers,
  OpticalSendController,
  OpticalTxProgress,
  PreparedSendPayload,
} from "./types";
import {
  MAX_MESSAGE_BYTES,
  formatCameraError,
  formatMicError,
  randomId,
} from "./util";

/* ------------------------------------------------------------------ *
 * Payload registry (keeps large Uint8Arrays outside Zustand state)
 * ------------------------------------------------------------------ */

const payloadRegistry = new Map<string, PackedPayload>();
const MAX_REGISTRY_ENTRIES = 4;

function registerPayload(packed: PackedPayload, textPreview?: string): PreparedSendPayload {
  const id = randomId("payload");
  payloadRegistry.set(id, packed);
  while (payloadRegistry.size > MAX_REGISTRY_ENTRIES) {
    const oldest = payloadRegistry.keys().next().value;
    if (oldest === undefined) break;
    payloadRegistry.delete(oldest);
  }
  return {
    id,
    metadata: packed.metadata,
    sha256: packed.sha256,
    advice: packed.advice,
    textPreview,
    subkind: textPreview !== undefined ? detectTextSubkind(textPreview) : undefined,
  };
}

function lookupPayload(prepared: PreparedSendPayload): PackedPayload {
  const packed = payloadRegistry.get(prepared.id);
  if (!packed) {
    throw new Error("待发送内容已释放，请重新输入或选择文件。");
  }
  return packed;
}

export function forgetPayload(prepared: PreparedSendPayload | null | undefined): void {
  if (!prepared) return;
  payloadRegistry.delete(prepared.id);
}

/* ------------------------------------------------------------------ *
 * Helpers & shared utilities
 * ------------------------------------------------------------------ */

function abortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function nextLocalMsgId(): number {
  return (Math.floor(Math.random() * 0x7fffffff) >>> 0) || 1;
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, 0));
}

let zxingPrepared: Promise<unknown> | null = null;
function ensureBrowserZXing(): Promise<unknown> {
  if (!zxingPrepared) {
    zxingPrepared = Promise.resolve(
      prepareZXingModule({
        overrides: {
          locateFile: (path: string, prefix: string) =>
            path.endsWith(".wasm") ? readerWasmUrl : prefix + path,
        },
        fireImmediately: true,
      }),
    );
  }
  return zxingPrepared;
}

/** Eagerly warm up RaptorQ WASM (safe to call multiple times). */
export async function initCoreRuntime(): Promise<void> {
  await ensureRaptorQ();
}

/** Unlock the shared AudioContext synchronously inside a user gesture. */
export function primeAudio(): void {
  primeAudioContext();
}

/** Play a click-free high-frequency calibration pulse for silent-floor check. */
export async function playSilentCalibration(
  frequencyHz: number,
  durationSec = 0.6,
): Promise<{ ok: boolean; reason?: string }> {
  return playCalibrationPulse(frequencyHz, durationSec);
}

/** Lightweight transport recommendation preview for live composer feedback. */
export function previewTransportAdvice(bytes: number, kind: PayloadKind): TransportAdvice {
  return adviseTransport(Math.max(0, bytes), kind);
}

/** Classify text into URL / OTP / JSON / Code / Plain Text for smart UX chips. */
export function classifyText(text: string): TextSubkind {
  return detectTextSubkind(text);
}

/** Pack text, image, file, or multi-file bundle into a verified v3 envelope. */
export async function preparePayload(
  input: PackInput,
  options: { passphrase?: string; compress?: boolean } = {},
): Promise<PreparedSendPayload> {
  if (input.kind === "text" && input.text.length === 0) {
    throw new Error("请先输入或粘贴文本内容。");
  }
  const packed = await packPayload(input, options);
  if (packed.bytes.length > MAX_MESSAGE_BYTES) {
    throw new Error(`打包后大小 ${Math.round(packed.bytes.length / 1024)} KiB，超过 4 MiB 上限。`);
  }
  const textPreview = input.kind === "text" ? input.text : undefined;
  return registerPayload(packed, textPreview);
}

export async function compressImageFile(
  file: File,
  options: { maxDimension?: number; quality?: number } = {},
): Promise<CompressResult> {
  const original = new Uint8Array(await file.arrayBuffer());
  try {
    const compressed = await imageCompression(file, {
      maxWidthOrHeight: options.maxDimension ?? 2048,
      initialQuality: options.quality ?? 0.82,
      useWebWorker: true,
      maxIteration: 10,
    });
    if (compressed && compressed.size > 0 && compressed.size < original.byteLength) {
      const data = new Uint8Array(await compressed.arrayBuffer());
      return {
        data,
        name: compressed.name || file.name,
        mime: compressed.type || file.type || "image/jpeg",
        originalSize: file.size,
        size: data.byteLength,
        compressed: true,
      };
    }
  } catch {
    /* Best-effort compression; keep original image bytes. */
  }
  return {
    data: original,
    name: file.name,
    mime: file.type || "application/octet-stream",
    originalSize: file.size,
    size: original.byteLength,
    compressed: false,
  };
}

export function inspectIncomingEnvelope(bytes: Uint8Array) {
  return inspectEnvelope(bytes);
}

export async function unpackIncomingEnvelope(
  bytes: Uint8Array,
  passphrase?: string,
): Promise<
  | { ok: true; payload: DecodedPayload; subkind?: TextSubkind }
  | { ok: false; wrongPassphrase: boolean; message: string }
> {
  try {
    const payload = await unpackPayload(bytes, { passphrase });
    const subkind = payload.text !== undefined ? detectTextSubkind(payload.text) : undefined;
    return { ok: true, payload, subkind };
  } catch (error: unknown) {
    if (error instanceof WrongPassphraseError) {
      return { ok: false, wrongPassphrase: true, message: "口令不正确，请重新输入。" };
    }
    if (error instanceof PassphraseRequiredError) {
      return { ok: false, wrongPassphrase: true, message: "此消息已加密，请输入口令解锁。" };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, wrongPassphrase: false, message: `解包校验失败：${message}` };
  }
}

/* ------------------------------------------------------------------ *
 * Ultrasonic TX (off-main-thread ggwave worker -> SoundPlayer)
 * ------------------------------------------------------------------ */

export interface StartAcousticSendOptions {
  readonly profile: AcousticProfileId;
  readonly volume: number;
  readonly loop: boolean;
  readonly onProgress?: (progress: AcousticTxProgress) => void;
  readonly onEnded?: () => void;
  readonly onError?: (message: string) => void;
}

function encodeFrameInWorker(
  worker: Worker,
  request: Omit<Extract<AcousticWorkerRequest, { type: "encode-frame" }>, "type" | "requestId">,
  requestId: number,
): Promise<{ pcm: Float32Array; sampleRate: number }> {
  return new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent<AcousticWorkerResponse>) => {
      const data = event.data;
      if (!data) return;
      if (data.type === "encode-result" && data.requestId === requestId) {
        cleanup();
        resolve({ pcm: data.pcm, sampleRate: data.sampleRate });
      } else if (data.type === "error" && (data.requestId === undefined || data.requestId === requestId)) {
        cleanup();
        reject(new Error(data.message));
      }
    };
    const onError = (event: ErrorEvent) => {
      cleanup();
      reject(new Error(event.message || "超声波编码线程异常"));
    };
    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    const payload: AcousticWorkerRequest = {
      type: "encode-frame",
      requestId,
      ...request,
    };
    worker.postMessage(payload);
  });
}

export async function startAcousticSend(
  prepared: PreparedSendPayload,
  options: StartAcousticSendOptions,
): Promise<AcousticSendController> {
  const packed = lookupPayload(prepared);
  if (packed.bytes.length > ACOUSTIC_HARD_CAP_BYTES) {
    throw new Error(
      `内容打包后 ${Math.round(packed.bytes.length / 1024 * 10) / 10} KB，超过无声声波 4 KB 上限，请切换为「光码」发送。`,
    );
  }

  const profileSpec = ACOUSTIC_PROFILES[options.profile];
  const safeVolume = clampSafeVolume(options.volume, profileSpec.defaultVolume);
  const sampleRate = getPlaybackSampleRate();
  const singleFrame = packed.bytes.length <= STD_SINGLE_MAX_PAYLOAD;

  const frameInputs: AcousticFrameInput[] = [];
  if (singleFrame) {
    frameInputs.push({ kind: "single", payload: packed.bytes });
  } else {
    await ensureRaptorQ();
    const batch = await createCompactDroplets(packed.bytes, { mtu: 64 });
    for (const droplet of batch.droplets) {
      frameInputs.push({ kind: "fountain", payload: droplet });
    }
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL("../workers/acoustic.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error: unknown) {
    throw new Error(
      `无法启动超声波编码线程：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const pcmFrames: Float32Array[] = [];
  let effectiveSr = sampleRate;
  try {
    for (let i = 0; i < frameInputs.length; i++) {
      const result = await encodeFrameInWorker(
        worker,
        {
          sampleRate,
          profile: options.profile,
          volume: safeVolume,
          input: frameInputs[i]!,
          repeats: 1,
        },
        i + 1,
      );
      pcmFrames.push(result.pcm);
      effectiveSr = result.sampleRate;
    }
  } finally {
    worker.terminate();
  }

  const frameBytes =
    singleFrame && packed.bytes.length <= SHORT_MAX_PAYLOAD ? SHORT_FRAME_BYTES : STD_FRAME_BYTES;
  const repeats = singleFrame ? (options.loop ? undefined : 2) : undefined;
  const loop = singleFrame ? options.loop : true;
  const gapSec = singleFrame ? 0.3 : 0.25;
  const estimatedSec = estimateDurationSec(
    profileSpec,
    frameBytes,
    singleFrame ? (repeats ?? 1) : frameInputs.length,
    gapSec,
  );

  const wakeLock = new WakeLockManager();
  void wakeLock.acquire();

  const player = new SoundPlayer();
  let stopped = false;

  const releaseWake = () => {
    void wakeLock.release();
  };

  player.play(pcmFrames, {
    loop,
    repeats,
    gapSec,
    sampleRate: effectiveSr,
    onProgress: (p) => {
      if (stopped) return;
      options.onProgress?.({
        frameIndex: p.index,
        frameCount: pcmFrames.length,
        cycle: p.cycle,
        totalCycles: repeats ?? null,
        elapsedSec: p.elapsedSec,
        estimatedSec,
        profile: options.profile,
        singleFrame,
      });
    },
    onEnded: () => {
      stopped = true;
      releaseWake();
      options.onEnded?.();
    },
    onError: (err) => {
      stopped = true;
      releaseWake();
      options.onError?.(err.message);
    },
  });

  return {
    pause: () => player.pause(),
    resume: () => player.resume(),
    stop: () => {
      if (stopped) return;
      stopped = true;
      player.stop();
      releaseWake();
    },
    get paused() {
      return player.paused;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Ultrasonic RX (MicCapture -> acoustic.worker.ts -> CompactFountainAssembler)
 * ------------------------------------------------------------------ */

export interface StartReceiveOptions {
  readonly signal?: AbortSignal;
}

export async function startAcousticReceive(
  handlers: AcousticReceiveHandlers = {},
  options: StartReceiveOptions = {},
): Promise<AcousticReceiveController> {
  const { signal } = options;
  if (signal?.aborted) throw abortError();

  await ensureRaptorQ();
  if (signal?.aborted) throw abortError();

  let worker: Worker;
  try {
    worker = new Worker(new URL("../workers/acoustic.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error: unknown) {
    throw new Error(
      `无法启动超声波解码线程：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const assembler = new CompactFountainAssembler();
  let framesSeen = 0;
  let framesDecoded = 0;
  let framesFailed = 0;
  let stopped = false;

  const emitStats = () => {
    handlers.onStats?.({ framesSeen, framesDecoded, framesFailed });
  };

  worker.onmessage = (event: MessageEvent<AcousticWorkerResponse>) => {
    if (stopped) return;
    const data = event.data;
    if (!data) return;

    if (data.type === "rx-frame") {
      framesSeen += 1;
      const frame = data.frame;
      if (frame.kind === "single") {
        framesDecoded += 1;
        emitStats();
        handlers.onEnvelope?.(frame.payload, nextLocalMsgId());
        return;
      }

      const res = assembler.ingest(frame.payload);
      if (res.kind === "complete") {
        framesDecoded += 1;
        emitStats();
        handlers.onEnvelope?.(res.data, res.msgId);
      } else if (res.kind === "progress") {
        framesDecoded += 1;
        emitStats();
        handlers.onProgress?.({
          msgId: res.msgId,
          received: res.received,
          required: res.required,
          transferLength: res.transferLength,
        });
      } else if (res.kind === "error") {
        framesFailed += 1;
        emitStats();
      }
      return;
    }

    if (data.type === "error") {
      handlers.onError?.(`超声波解码异常：${data.message}`);
    }
  };

  worker.onerror = (event: ErrorEvent) => {
    if (stopped) return;
    handlers.onError?.(`超声波解码线程异常：${event.message || "未知错误"}`);
  };

  let workerInitialized = false;
  const capture = new MicCapture({
    spectrumIntervalMs: 70,
    onSamples: (samples, sampleRate) => {
      if (stopped) return;
      if (!workerInitialized) {
        workerInitialized = true;
        const initMsg: AcousticWorkerRequest = {
          type: "init-rx",
          sampleRate,
        };
        worker.postMessage(initMsg);
      }
      const copy = samples.slice();
      const feedMsg: AcousticWorkerRequest = {
        type: "feed-pcm",
        samples: copy,
      };
      worker.postMessage(feedMsg, [copy.buffer]);
    },
    onLevel: (level) => {
      if (!stopped) handlers.onLevel?.(level);
    },
    onSpectrum: (snapshot) => {
      if (!stopped) handlers.onSpectrum?.(snapshot);
    },
    onError: (error) => {
      if (!stopped) handlers.onError?.(formatMicError(error));
    },
  });

  try {
    await capture.start();
  } catch (error: unknown) {
    worker.terminate();
    throw new Error(formatMicError(error));
  }

  if (signal?.aborted) {
    await capture.stop().catch(() => undefined);
    worker.terminate();
    throw abortError();
  }

  // Ensure worker RX is initialized even before the second audio block arrives.
  if (!workerInitialized && capture.sampleRate > 0) {
    workerInitialized = true;
    const initMsg: AcousticWorkerRequest = {
      type: "init-rx",
      sampleRate: capture.sampleRate,
    };
    worker.postMessage(initMsg);
  }

  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await capture.stop().catch(() => undefined);
      try {
        const disposeMsg: AcousticWorkerRequest = { type: "dispose-rx" };
        worker.postMessage(disposeMsg);
      } catch {
        /* worker may already be gone */
      }
      worker.terminate();
      assembler.reset();
    },
    runHardwareCheck: async (): Promise<HardwareDiagnosis> => {
      const snapshots: UltrasonicSpectrumSnapshot[] = [];
      const sr = capture.sampleRate;
      const sampleCount = 18;
      for (let i = 0; i < sampleCount; i++) {
        if (stopped) break;
        const snap = capture.getSpectrumSnapshot();
        if (snap) snapshots.push(snap);
        await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 110));
      }
      return diagnoseUltrasonicHardware(snapshots, sr);
    },
  };
}

/* ------------------------------------------------------------------ *
 * Optical TX (uqr + Path2D OpticalTransmitter + WakeLock)
 * ------------------------------------------------------------------ */

export interface StartOpticalSendOptions {
  readonly density: OpticalDensityId;
  readonly fps?: number;
  readonly onProgress?: (progress: OpticalTxProgress) => void;
  readonly onError?: (message: string) => void;
}

async function buildOpticalFrames(
  packed: PackedPayload,
  density: OpticalDensityId,
): Promise<string[]> {
  const preset = OPTICAL_DENSITIES[density];
  if (packed.bytes.length <= preset.singleFrameMaxBytes) {
    return [encodeOpticalText("single", packed.bytes)];
  }
  await ensureRaptorQ();
  const message = await FountainMessage.fromEnvelope(packed.bytes, {
    mtu: preset.mtu,
    kind: packed.metadata.kind,
    name: packed.metadata.name,
  });
  return message.schedule({ repeatManifestEvery: 6 }).map((pkt) => encodeOpticalText("fountain", pkt));
}

export async function startOpticalSend(
  canvas: HTMLCanvasElement,
  prepared: PreparedSendPayload,
  options: StartOpticalSendOptions,
): Promise<OpticalSendController> {
  const packed = lookupPayload(prepared);
  const preset = OPTICAL_DENSITIES[options.density];
  const frames = await buildOpticalFrames(packed, options.density);

  const wakeLock = new WakeLockManager();
  void wakeLock.acquire();

  const transmitter = new OpticalTransmitter(canvas);
  let stopped = false;

  transmitter.start(frames, {
    density: options.density,
    fps: options.fps ?? preset.targetFps,
    ecc: preset.ecc,
    border: preset.border,
    onFrame: (ev) => {
      if (stopped) return;
      options.onProgress?.({
        frameIndex: ev.frameIndex,
        frameCount: ev.frameCount,
        cycle: ev.cycle,
        fps: ev.fps,
        actualFps: ev.actualFps,
        staticMode: ev.staticMode,
        density: ev.density,
        qrVersion: ev.qrVersion,
      });
    },
    onError: (err) => {
      stopped = true;
      void wakeLock.release();
      options.onError?.(err.message);
    },
  });

  return {
    setFps: (fps: number) => transmitter.setFps(fps),
    switchDensity: async (nextDensity: OpticalDensityId) => {
      if (stopped) return;
      const nextPreset = OPTICAL_DENSITIES[nextDensity];
      const nextFrames = await buildOpticalFrames(packed, nextDensity);
      if (stopped) return;
      transmitter.updateFrames(nextFrames, {
        density: nextDensity,
        fps: nextPreset.targetFps,
        ecc: nextPreset.ecc,
        border: nextPreset.border,
      });
    },
    pause: () => transmitter.pause(),
    resume: () => transmitter.resume(),
    stop: () => {
      if (stopped) return;
      stopped = true;
      transmitter.stop();
      void wakeLock.release();
    },
    get paused() {
      return transmitter.paused;
    },
  };
}

export function renderQrPlaceholder(canvas: HTMLCanvasElement): void {
  try {
    renderStaticQr(canvas, "SONICDROP 2.0", { ecc: "L", border: 4 });
  } catch {
    /* Decorative placeholder only. */
  }
}

/* ------------------------------------------------------------------ *
 * Optical RX (Camera + OpticalScanner + FountainAssembler + WakeLock)
 * ------------------------------------------------------------------ */

export interface StartOpticalReceiveOptions extends StartReceiveOptions {
  readonly deviceId?: string;
  readonly preferNative?: boolean;
}

export async function startOpticalReceive(
  video: HTMLVideoElement,
  handlers: OpticalReceiveHandlers = {},
  options: StartOpticalReceiveOptions = {},
): Promise<OpticalReceiveController> {
  const { signal } = options;
  if (signal?.aborted) throw abortError();

  await ensureRaptorQ();
  if (signal?.aborted) throw abortError();

  let session: CameraSession;
  try {
    session = await openCamera({
      deviceId: options.deviceId,
      facingMode: "environment",
      signal,
    });
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      (error as { name?: unknown }).name === "AbortError"
    ) {
      throw error;
    }
    throw new Error(formatCameraError(error));
  }

  video.muted = true;
  video.playsInline = true;
  video.srcObject = session.stream;
  try {
    await video.play();
  } catch {
    /* Muted autoplay is allowed across targets; frame capture proceeds anyway. */
  }

  if (signal?.aborted) {
    stopCamera(session);
    video.srcObject = null;
    throw abortError();
  }

  const wakeLock = new WakeLockManager();
  void wakeLock.acquire();

  const assembler = new FountainAssembler({ maxMtu: FOUNTAIN_MTU });
  const seenStaticFrames = new Set<string>();
  const msgStartTimes = new Map<number, { startedAt: number; bytesPerSymbol: number; totalBytes: number }>();

  let latestMsgId = 0;
  let latestReceived = 0;
  let latestRequired = 0;
  let latestTotalBytes = 0;
  let latestBytesPerSec = 0;
  let latestEtaSec = 0;
  let stopped = false;

  const scanner = new OpticalScanner(video, {
    preferNative: options.preferNative ?? true,
    onDecode: (event) => {
      if (stopped) return;
      const frame = decodeOpticalText(event.text);
      if (!frame) return;

      if (frame.kind === "single") {
        if (seenStaticFrames.has(event.text)) return;
        seenStaticFrames.add(event.text);
        if (seenStaticFrames.size > 64) {
          const oldest = seenStaticFrames.values().next().value;
          if (oldest !== undefined) seenStaticFrames.delete(oldest);
        }
        latestReceived = 1;
        latestRequired = 1;
        latestTotalBytes = frame.payload.length;
        handlers.onEnvelope?.(frame.payload, nextLocalMsgId());
        return;
      }

      let ingestEvent: ReturnType<FountainAssembler["ingest"]> = null;
      try {
        ingestEvent = assembler.ingest(frame.payload);
      } catch {
        return;
      }
      if (!ingestEvent) return;

      if (ingestEvent.kind === "manifest") {
        const m = ingestEvent.manifest;
        latestMsgId = m.msgId;
        latestTotalBytes = m.size;
        latestRequired = m.fountain?.sourceSymbols ?? Math.max(1, m.chunks);
        if (!msgStartTimes.has(m.msgId)) {
          msgStartTimes.set(m.msgId, {
            startedAt: performance.now(),
            bytesPerSymbol: m.fountain?.mtu ?? 640,
            totalBytes: m.size,
          });
        }
      } else if (ingestEvent.kind === "progress") {
        latestMsgId = ingestEvent.msgId;
        latestReceived = ingestEvent.received;
        if (ingestEvent.total > 0) latestRequired = ingestEvent.total;
        const tracker = msgStartTimes.get(ingestEvent.msgId);
        if (tracker) {
          const elapsedSec = Math.max(0.15, (performance.now() - tracker.startedAt) / 1000);
          const gotBytes = Math.min(tracker.totalBytes, ingestEvent.received * tracker.bytesPerSymbol);
          latestBytesPerSec = Math.round(gotBytes / elapsedSec);
          const remainingBytes = Math.max(0, tracker.totalBytes - gotBytes);
          latestEtaSec = latestBytesPerSec > 0 ? Number((remainingBytes / latestBytesPerSec).toFixed(1)) : 0;
        }
      } else if (ingestEvent.kind === "complete") {
        const m = ingestEvent.message.manifest;
        latestMsgId = m.msgId;
        latestReceived = latestRequired || 1;
        latestRequired = latestRequired || 1;
        latestTotalBytes = m.size;
        latestEtaSec = 0;
        msgStartTimes.delete(m.msgId);
        handlers.onEnvelope?.(ingestEvent.message.data, m.msgId);
      }
    },
    onTelemetry: (telemetry) => {
      if (stopped) return;
      handlers.onTelemetry?.({
        msgId: latestMsgId,
        received: latestReceived,
        required: latestRequired,
        totalBytes: latestTotalBytes,
        bytesPerSec: latestBytesPerSec,
        fps: telemetry.fps,
        decodeMs: telemetry.decodeMs,
        engine: telemetry.engine,
        etaSec: latestEtaSec,
        position: telemetry.position,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
      });
    },
    onError: (err) => {
      if (stopped) return;
      stopped = true;
      scanner.stop();
      stopCamera(session);
      try {
        video.srcObject = null;
      } catch {
        /* ignore */
      }
      assembler.reset();
      void wakeLock.release();
      handlers.onError?.(err.message);
    },
  });

  const engine = await scanner.start();

  return {
    get capabilities() {
      return session.capabilities;
    },
    get activeDeviceId() {
      return session.deviceId;
    },
    get engine() {
      return engine;
    },
    listCameras: () => listVideoDevices(),
    switchCamera: async (deviceId: string) => {
      if (stopped) return session.capabilities;
      session = await switchCamera(session, deviceId);
      video.srcObject = session.stream;
      try {
        await video.play();
      } catch {
        /* ignore */
      }
      return session.capabilities;
    },
    setTorch: (enabled: boolean) => setTorch(session.track, enabled),
    setZoom: (zoom: number) => setZoom(session.track, zoom),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      scanner.stop();
      stopCamera(session);
      try {
        video.srcObject = null;
      } catch {
        /* ignore */
      }
      assembler.reset();
      await wakeLock.release();
    },
  };
}

/* ------------------------------------------------------------------ *
 * End-to-End Self-Test Loopbacks (no speaker/mic/camera hardware needed)
 * ------------------------------------------------------------------ */

export async function runAcousticLoopback(): Promise<LoopbackReport> {
  const startedAt = performance.now();
  // 6 B text without `name` packs into an 87 B v3 SD3 envelope (<= 89 B
  // STD_SINGLE_MAX_PAYLOAD -> 1 crisp 96 B ultrasonic frame for fast E2E).
  // Both single-frame and Tier-2 compact fountain paths are supported below.
  const sampleText = "SD-OK!";
  let packetsSent = 1;
  try {
    const packed = await packPayload({ kind: "text", text: sampleText });
    await yieldToBrowser();

    const frameInputs: AcousticFrameInput[] = [];
    const singleFrame = packed.bytes.length <= STD_SINGLE_MAX_PAYLOAD;
    if (singleFrame) {
      frameInputs.push({ kind: "single", payload: packed.bytes });
    } else {
      await ensureRaptorQ();
      const batch = await createCompactDroplets(packed.bytes, { mtu: 64, repairSymbols: 0 });
      for (const droplet of batch.droplets) {
        frameInputs.push({ kind: "fountain", payload: droplet });
      }
    }
    packetsSent = frameInputs.length;

    const tx = await UltrasonicTransmitter.create({ sampleRate: 48_000 });
    const pcmFrames: Float32Array[] = [];
    let worstLeakageDbc = -Infinity;

    for (const input of frameInputs) {
      await yieldToBrowser();
      const pcm = tx.encodeFrame(input, { profile: "ultra-silent", volume: 18 });
      const leakage = measureAudibleLeakageDb(pcm, 48_000, 17_500);
      if (leakage.leakageDbc > worstLeakageDbc) {
        worstLeakageDbc = leakage.leakageDbc;
      }
      pcmFrames.push(pcm);
    }

    const rx = await UltrasonicReceiver.create({
      sampleRate: 48_000,
      profiles: ["ultra-silent"],
    });
    const decodedFrames: DecodedAcousticFrame[] = [];
    const gap = new Float32Array(Math.round(48_000 * 0.25));
    try {
      const chunkSize = 4096;
      const feedAll = (buf: Float32Array) => {
        for (let offset = 0; offset < buf.length; offset += chunkSize) {
          const end = Math.min(buf.length, offset + chunkSize);
          decodedFrames.push(...rx.feed(buf.subarray(offset, end)));
        }
      };
      for (let i = 0; i < pcmFrames.length; i++) {
        await yieldToBrowser();
        feedAll(pcmFrames[i]!);
        if (i + 1 < pcmFrames.length) feedAll(gap);
      }
      decodedFrames.push(...rx.flush());
    } finally {
      rx.dispose();
    }

    let recoveredEnvelope: Uint8Array | null = null;
    let packetsDecoded = 0;

    if (singleFrame) {
      const hit = decodedFrames.find((f) => f.kind === "single");
      if (hit) {
        packetsDecoded = 1;
        recoveredEnvelope = hit.payload;
      }
    } else {
      const assembler = new CompactFountainAssembler();
      try {
        for (const frame of decodedFrames) {
          if (frame.kind !== "fountain") continue;
          const ev = assembler.ingest(frame.payload);
          if (ev.kind === "progress") {
            packetsDecoded += 1;
          } else if (ev.kind === "complete") {
            packetsDecoded += 1;
            recoveredEnvelope = ev.data;
          }
        }
      } finally {
        assembler.reset();
      }
    }

    if (!recoveredEnvelope) {
      return {
        pass: false,
        transport: "acoustic",
        packetsSent,
        packetsDecoded,
        bytes: 0,
        durationMs: Math.round(performance.now() - startedAt),
        leakageDbc: Number(worstLeakageDbc.toFixed(1)),
        detail: `仅解出 ${packetsDecoded}/${packetsSent} 帧，未能重组完整超声波消息。`,
      };
    }

    const unpacked = await unpackPayload(recoveredEnvelope);
    const matchesText = unpacked.text === sampleText && unpacked.sha256 === packed.sha256;
    const allDecoded = packetsDecoded === packetsSent;
    const isSilent = worstLeakageDbc <= -70;
    const pass = matchesText && allDecoded && isSilent;

    return {
      pass,
      transport: "acoustic",
      packetsSent,
      packetsDecoded,
      bytes: unpacked.data.byteLength,
      durationMs: Math.round(performance.now() - startedAt),
      sha256: unpacked.sha256,
      leakageDbc: Number(worstLeakageDbc.toFixed(1)),
      detail: pass
        ? `19.0 kHz 无声回环通过 · 17.5 kHz 以下泄漏 ${worstLeakageDbc.toFixed(1)} dBc · SHA-256 一致`
        : `回环校验异常（解码=${packetsDecoded}/${packetsSent}，文本一致=${String(matchesText)}，泄漏=${worstLeakageDbc.toFixed(1)} dBc）`,
    };
  } catch (error: unknown) {
    return {
      pass: false,
      transport: "acoustic",
      packetsSent,
      packetsDecoded: 0,
      bytes: 0,
      durationMs: Math.round(performance.now() - startedAt),
      detail: `无声回环失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function runOpticalLoopback(): Promise<LoopbackReport> {
  const startedAt = performance.now();
  const sampleText =
    "SonicDrop 2.0 Optical Loopback Self-Test\n" +
    "Base45 Alphanumeric + uqr + zxing-wasm + RaptorQ RFC 6330\n".repeat(28);
  try {
    await ensureRaptorQ();
    await ensureBrowserZXing();

    const packed = await packPayload({ kind: "text", text: sampleText, name: "optical-test.txt" });
    const message = await FountainMessage.fromEnvelope(packed.bytes, {
      mtu: OPTICAL_DENSITIES.balanced.mtu,
      kind: "text",
      name: "optical-test.txt",
    });
    const packets = message.packets();
    const assembler = new FountainAssembler({ maxMtu: FOUNTAIN_MTU });

    let packetsDecoded = 0;
    let recoveredEnvelope: Uint8Array | null = null;

    for (const pkt of packets) {
      await yieldToBrowser();
      const qrText = encodeOpticalText("fountain", pkt);
      const matrix = generateQrMatrix(qrText, {
        ecc: OPTICAL_DENSITIES.balanced.ecc,
        border: OPTICAL_DENSITIES.balanced.border,
      });
      const rgba = renderQrMatrixToRgba(matrix, 4);
      const results = await readBarcodes(
        {
          data: rgba.data,
          width: rgba.width,
          height: rgba.height,
          colorSpace: "srgb",
        } as ImageData,
        {
          formats: ["QRCode"],
          maxNumberOfSymbols: 1,
          tryHarder: false,
          tryRotate: false,
          tryInvert: false,
        },
      );
      const decodedQr = results.find((r) => r.isValid && r.text.length > 0);
      if (!decodedQr) continue;
      const frame = decodeOpticalText(decodedQr.text);
      if (!frame || frame.kind !== "fountain") continue;
      packetsDecoded += 1;
      const ev = assembler.ingest(frame.payload);
      if (ev?.kind === "complete") {
        recoveredEnvelope = ev.message.data;
      }
    }

    assembler.reset();

    if (!recoveredEnvelope) {
      return {
        pass: false,
        transport: "optical",
        packetsSent: packets.length,
        packetsDecoded,
        bytes: 0,
        durationMs: Math.round(performance.now() - startedAt),
        detail: `仅解码 ${packetsDecoded}/${packets.length} 帧，未能重组完整消息。`,
      };
    }

    const unpacked = await unpackPayload(recoveredEnvelope);
    const pass = unpacked.text === sampleText && unpacked.sha256 === packed.sha256;

    return {
      pass,
      transport: "optical",
      packetsSent: packets.length,
      packetsDecoded,
      bytes: unpacked.data.byteLength,
      durationMs: Math.round(performance.now() - startedAt),
      sha256: unpacked.sha256,
      detail: pass
        ? `${packetsDecoded}/${packets.length} 帧 Base45 光码经 ZXing WASM 解码并重组，SHA-256 一致`
        : "光码重组后 SHA-256 校验不一致。",
    };
  } catch (error: unknown) {
    return {
      pass: false,
      transport: "optical",
      packetsSent: 0,
      packetsDecoded: 0,
      bytes: 0,
      durationMs: Math.round(performance.now() - startedAt),
      detail: `光码回环失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
