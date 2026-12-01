/**
 * Unified SonicDrop 2.0 Session Engine.
 *
 * Coordinates:
 *  - Payload pipeline (`packPayload`, `unpackPayload`, `inspectEnvelope`, `adviseTransport`)
 *  - Zero-stall ultrasonic TX/RX (`acoustic.worker.ts`, `MicCapture`, `SoundPlayer`,
 *    compact-text fast-path + self-contained chunk/XOR reassembly + 1 s silent half-duplex ACK
 *    + silent background diagnosis)
 *  - High-speed optical QR TX/RX (`OpticalTransmitter`, `OpticalScanner`, `camera`, `WakeLockManager`, `FountainAssembler`)
 *  - Self-test loopbacks (`runAcousticLoopback`, `runOpticalLoopback`)
 */

import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import readerWasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
// Vendored: upstream defaults its worker loader to a jsDelivr CDN, which breaks offline PWA.
import imageCompression from "../vendor/browser-image-compression.js";
import {
  ACK_FRAME_BYTES,
  ACOUSTIC_PROFILES,
  AcousticChunkAssembler,
  COMPACT_TEXT_MAX_BYTES,
  COMPACT_TEXT_SHORT_MAX,
  DEFAULT_ACOUSTIC_PROFILE,
  SHORT_FRAME_BYTES,
  STD_FRAME_BYTES,
  UltrasonicReceiver,
  UltrasonicTransmitter,
  clampSafeVolume,
  computeAcousticAckTag,
  encodeAcousticChunks,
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
  safeInflate,
  smartCompress,
  unpackPayload,
  type PackInput,
  type PackedPayload,
} from "../core/pipeline";
import { sha256Hex, utf8Decode, utf8Encode } from "../core/protocol/codec";
import type { DecodedPayload, PayloadKind, TextSubkind, TransportAdvice } from "../core/protocol/types";
import { MicCapture } from "../audio/capture";
import {
  SoundPlayer,
  getPlaybackSampleRate,
  primeAudio as primeAudioContext,
} from "../audio/player";
import {
  diagnoseUltrasonicHardware,
  type UltrasonicSpectrumSnapshot,
} from "../audio/spectrum";
import {
  OpticalScanner,
  OpticalTransmitter,
  WakeLockManager,
  listVideoDevices,
  openCamera,
  setTorch,
  stopCamera,
  switchCamera,
  type CameraSession,
} from "../optical";
import type {
  AcousticWorkerRequest,
  AcousticWorkerResponse,
} from "../workers/acoustic.worker";
import type {
  AcousticReceiveController,
  AcousticReceiveHandlers,
  AcousticSendController,
  AcousticTxProgress,
  CompressResult,
  LoopbackReport,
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
  isIosDevice,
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

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
    throw new Error(`内容大小 ${Math.round(packed.bytes.length / 1024)} KB，超过 4 MB 上限。`);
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
      return { ok: false, wrongPassphrase: true, message: "密码不正确，请重新输入。" };
    }
    if (error instanceof PassphraseRequiredError) {
      return { ok: false, wrongPassphrase: true, message: "此消息已加密，请输入密码解锁。" };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, wrongPassphrase: false, message: `校验失败：${message}` };
  }
}

/* ------------------------------------------------------------------ *
 * Silent Sound TX & Half-Duplex 1s ACK (acoustic.worker.ts + SoundPlayer)
 * ------------------------------------------------------------------ */

export interface StartAcousticSendOptions {
  readonly onProgress?: (progress: AcousticTxProgress) => void;
  readonly onAcknowledged?: () => void;
  readonly onEnded?: () => void;
  readonly onError?: (message: string) => void;
}

const COMPACT_TEXT_REPEATS = 8;
const CHUNK_GAP_SEC = 0.25;
const NO_ACK_ROUND_GAP_MS = 450;
const ACK_EMIT_DELAY_MS = 150;
const ACK_LISTEN_WINDOW_MS = 2_000;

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
      reject(new Error(event.message || "声音发送初始化失败"));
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

/**
 * Best-effort 1-second silent ACK reply played by the receiver right after
 * decoding a verified acoustic transfer. Never throws or disrupts receiving.
 */
export async function emitAcousticAck(ackTag: number): Promise<void> {
  let worker: Worker | null = null;
  try {
    const profileId = DEFAULT_ACOUSTIC_PROFILE;
    const profileSpec = ACOUSTIC_PROFILES[profileId];
    const safeVolume = clampSafeVolume(profileSpec.defaultVolume, profileSpec.defaultVolume);
    const sampleRate = getPlaybackSampleRate();

    worker = new Worker(new URL("../workers/acoustic.worker.ts", import.meta.url), {
      type: "module",
    });
    const encoded = await encodeFrameInWorker(
      worker,
      {
        sampleRate,
        profile: profileId,
        volume: safeVolume,
        input: { kind: "ack", ackTag },
        repeats: 1,
      },
      1,
    );
    worker.terminate();
    worker = null;

    // Wait briefly so the sender finishes its burst and opens its listen window.
    await abortableDelay(ACK_EMIT_DELAY_MS);

    const playDurationMs = Math.ceil((encoded.pcm.length / encoded.sampleRate) * 1000);
    await new Promise<void>((resolve) => {
      let settled = false;
      const player = new SoundPlayer();
      const done = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(safetyTimer);
        player.stop();
        resolve();
      };
      const safetyTimer = globalThis.setTimeout(done, playDurationMs + 1500);
      player.play([encoded.pcm], {
        loop: false,
        repeats: 1,
        gapSec: 0,
        sampleRate: encoded.sampleRate,
        onEnded: done,
        onError: done,
      });
    });
  } catch {
    /* Silent-fail: best-effort ACK must never surface an error. */
  } finally {
    if (worker) {
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Check silently whether the sender can listen for a 1-second silent ACK
 * without EVER triggering a browser microphone permission prompt.
 */
async function canListenForAcousticAck(): Promise<boolean> {
  if (isIosDevice()) return false;
  if (typeof navigator === "undefined") return false;
  try {
    const permissions = navigator.permissions;
    if (!permissions?.query) return false;
    const status = await permissions.query({ name: "microphone" as PermissionName });
    return status.state === "granted";
  } catch {
    return false;
  }
}

/**
 * Open a lightweight 1-slot ACK-only listener for up to `windowMs`.
 * Always cleans up its mic track and worker cleanly; never throws.
 */
async function listenForAcousticAck(
  expectedAckTag: number,
  windowMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;

  let worker: Worker | null = null;
  let capture: MicCapture | null = null;
  let workerInitialized = false;
  let settled = false;

  return new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (matched: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        globalThis.clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener("abort", onAbort);
      const activeCapture = capture;
      capture = null;
      const activeWorker = worker;
      worker = null;
      if (activeCapture) {
        void activeCapture.stop().catch(() => undefined);
      }
      if (activeWorker) {
        try {
          const disposeMsg: AcousticWorkerRequest = { type: "dispose-rx" };
          activeWorker.postMessage(disposeMsg);
        } catch {
          /* ignore */
        }
        activeWorker.terminate();
      }
      resolve(matched);
    };

    const onAbort = () => finish(false);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      worker = new Worker(new URL("../workers/acoustic.worker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      finish(false);
      return;
    }

    worker.onmessage = (event: MessageEvent<AcousticWorkerResponse>) => {
      if (settled) return;
      const data = event.data;
      if (!data) return;
      if (
        data.type === "rx-frame" &&
        data.frame.kind === "ack" &&
        data.frame.ackTag === expectedAckTag
      ) {
        finish(true);
      }
    };

    worker.onerror = () => finish(false);

    capture = new MicCapture({
      onSamples: (samples, sampleRate) => {
        if (settled || !worker) return;
        if (!workerInitialized) {
          workerInitialized = true;
          const initMsg: AcousticWorkerRequest = {
            type: "init-rx",
            sampleRate,
            profiles: [DEFAULT_ACOUSTIC_PROFILE],
            frameSizes: [ACK_FRAME_BYTES],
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
      onError: () => finish(false),
    });

    timer = globalThis.setTimeout(() => finish(false), windowMs);

    void capture
      .start()
      .then(() => {
        if (settled || !capture || !worker) return;
        if (!workerInitialized && capture.sampleRate > 0) {
          workerInitialized = true;
          const initMsg: AcousticWorkerRequest = {
            type: "init-rx",
            sampleRate: capture.sampleRate,
            profiles: [DEFAULT_ACOUSTIC_PROFILE],
            frameSizes: [ACK_FRAME_BYTES],
          };
          worker.postMessage(initMsg);
        }
      })
      .catch(() => finish(false));
  });
}

export async function startAcousticSend(
  prepared: PreparedSendPayload,
  options: StartAcousticSendOptions = {},
): Promise<AcousticSendController> {
  const packed = lookupPayload(prepared);
  const profileId = DEFAULT_ACOUSTIC_PROFILE;
  const profileSpec = ACOUSTIC_PROFILES[profileId];
  const safeVolume = clampSafeVolume(profileSpec.defaultVolume, profileSpec.defaultVolume);
  const sampleRate = getPlaybackSampleRate();

  const frameInputs: AcousticFrameInput[] = [];
  let singleFrame = false;
  let frameBytes: typeof SHORT_FRAME_BYTES | typeof STD_FRAME_BYTES = STD_FRAME_BYTES;
  let expectedAckTag = computeAcousticAckTag(packed.bytes);

  // Ultra-compact zero-fragmentation fast-path for plain unencrypted short text.
  const canUseCompactText =
    packed.metadata.kind === "text" &&
    !packed.metadata.encrypted &&
    !packed.metadata.name &&
    prepared.textPreview !== undefined &&
    prepared.textPreview.length > 0;

  if (canUseCompactText) {
    const rawBytes = utf8Encode(prepared.textPreview!);
    const compressed = smartCompress(rawBytes, { mime: "text/plain" });
    if (compressed.data.length >= 1 && compressed.data.length <= COMPACT_TEXT_MAX_BYTES) {
      frameInputs.push({
        kind: "compact-text",
        payload: compressed.data,
        compressed: compressed.compression === "deflate",
      });
      singleFrame = true;
      frameBytes =
        compressed.data.length <= COMPACT_TEXT_SHORT_MAX ? SHORT_FRAME_BYTES : STD_FRAME_BYTES;
      expectedAckTag = computeAcousticAckTag(rawBytes);
    }
  }

  // Zero-fragmentation self-contained 64 B chunk + XOR parity schedule for longer/encrypted payloads.
  if (frameInputs.length === 0) {
    if (packed.bytes.length > ACOUSTIC_HARD_CAP_BYTES) {
      throw new Error("内容较大，请切换为「扫码传」发送。");
    }
    const chunks = encodeAcousticChunks(packed.bytes);
    for (const chunk of chunks) {
      frameInputs.push({ kind: "chunk", payload: chunk });
    }
    singleFrame = chunks.length === 1;
    frameBytes = STD_FRAME_BYTES;
    expectedAckTag = computeAcousticAckTag(packed.bytes);
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL("../workers/acoustic.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error: unknown) {
    throw new Error(
      `声音发送初始化失败：${error instanceof Error ? error.message : String(error)}`,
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
          profile: profileId,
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

  const computedRoundSec =
    pcmFrames.reduce((sum, frame) => sum + frame.length / effectiveSr, 0) +
    Math.max(0, pcmFrames.length - 1) * CHUNK_GAP_SEC;
  const roundDurationSec =
    computedRoundSec > 0
      ? computedRoundSec
      : estimateDurationSec(profileSpec, frameBytes, pcmFrames.length, CHUNK_GAP_SEC);

  const canListenForAck = await canListenForAcousticAck();
  const wakeLock = new WakeLockManager();
  void wakeLock.acquire();

  let stopped = false;
  let isPaused = false;
  let currentPlayer: SoundPlayer | null = null;
  const sessionAbort = new AbortController();
  const startedAt = performance.now();

  const releaseWake = () => {
    void wakeLock.release();
  };

  const maxRounds = singleFrame ? COMPACT_TEXT_REPEATS : Infinity;
  const totalCycles = singleFrame ? COMPACT_TEXT_REPEATS : null;

  const playOneRound = (round: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (stopped) {
        resolve();
        return;
      }
      const player = new SoundPlayer();
      currentPlayer = player;
      if (isPaused) {
        player.pause();
      }
      player.play(pcmFrames, {
        loop: false,
        repeats: 1,
        gapSec: CHUNK_GAP_SEC,
        sampleRate: effectiveSr,
        onProgress: (p) => {
          if (stopped) return;
          options.onProgress?.({
            frameIndex: p.index,
            frameCount: pcmFrames.length,
            cycle: round,
            totalCycles,
            elapsedSec: (performance.now() - startedAt) / 1000,
            estimatedSec: roundDurationSec,
            singleFrame,
            phase: "sending",
            roundElapsedSec: Math.min(roundDurationSec, p.elapsedSec),
            roundDurationSec,
          });
        },
        onEnded: () => {
          if (currentPlayer === player) currentPlayer = null;
          resolve();
        },
        onError: (err) => {
          if (currentPlayer === player) currentPlayer = null;
          reject(err);
        },
      });
    });

  void (async () => {
    try {
      for (let round = 0; round < maxRounds && !stopped; round++) {
        options.onProgress?.({
          frameIndex: 0,
          frameCount: pcmFrames.length,
          cycle: round,
          totalCycles,
          elapsedSec: (performance.now() - startedAt) / 1000,
          estimatedSec: roundDurationSec,
          singleFrame,
          phase: "sending",
          roundElapsedSec: 0,
          roundDurationSec,
        });

        await playOneRound(round);
        if (stopped) return;

        // If this was the final finite single-frame round, finish cleanly.
        if (round + 1 >= maxRounds) {
          stopped = true;
          releaseWake();
          options.onEnded?.();
          return;
        }

        if (canListenForAck) {
          options.onProgress?.({
            frameIndex: pcmFrames.length - 1,
            frameCount: pcmFrames.length,
            cycle: round,
            totalCycles,
            elapsedSec: (performance.now() - startedAt) / 1000,
            estimatedSec: roundDurationSec,
            singleFrame,
            phase: "waiting-ack",
            roundElapsedSec: roundDurationSec,
            roundDurationSec,
          });

          const acknowledged = await listenForAcousticAck(
            expectedAckTag,
            ACK_LISTEN_WINDOW_MS,
            sessionAbort.signal,
          );
          if (stopped) return;
          if (acknowledged) {
            stopped = true;
            releaseWake();
            options.onAcknowledged?.();
            return;
          }
        } else {
          await abortableDelay(NO_ACK_ROUND_GAP_MS, sessionAbort.signal);
          if (stopped) return;
        }
      }
    } catch (error: unknown) {
      if (stopped) return;
      stopped = true;
      releaseWake();
      options.onError?.(error instanceof Error ? error.message : String(error));
    }
  })();

  return {
    pause: () => {
      isPaused = true;
      currentPlayer?.pause();
    },
    resume: () => {
      isPaused = false;
      currentPlayer?.resume();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      sessionAbort.abort();
      currentPlayer?.stop();
      currentPlayer = null;
      releaseWake();
    },
    get paused() {
      return isPaused;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Silent Sound RX (MicCapture -> acoustic.worker.ts -> Chunk/CompactText)
 * ------------------------------------------------------------------ */

export interface StartReceiveOptions {
  readonly signal?: AbortSignal;
}

const COMPACT_DEDUPE_WINDOW_MS = 15_000;
const BG_DIAGNOSIS_SNAPSHOTS = 16;
const MIC_FALLBACK_HINT = "当前环境噪音较大或设备麦克风受限，建议直接用「扫码接收」";

export async function startAcousticReceive(
  handlers: AcousticReceiveHandlers = {},
  options: StartReceiveOptions = {},
): Promise<AcousticReceiveController> {
  const { signal } = options;
  if (signal?.aborted) throw abortError();

  let worker: Worker;
  try {
    worker = new Worker(new URL("../workers/acoustic.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error: unknown) {
    throw new Error(
      `声音接收初始化失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const chunkAssembler = new AcousticChunkAssembler();
  const fountainAssembler = new CompactFountainAssembler();
  let framesSeen = 0;
  let framesDecoded = 0;
  let framesFailed = 0;
  let stopped = false;
  let lastCompactText: { sha256: string; lastAt: number } | null = null;

  const bgSnapshots: UltrasonicSpectrumSnapshot[] = [];
  let bgDiagnosed = false;
  let hintShown = false;

  const emitStats = () => {
    handlers.onStats?.({ framesSeen, framesDecoded, framesFailed });
  };

  const clearHintOnSuccess = () => {
    bgDiagnosed = true;
    if (hintShown) {
      hintShown = false;
      handlers.onHardwareHint?.(null);
    }
  };

  worker.onmessage = (event: MessageEvent<AcousticWorkerResponse>) => {
    if (stopped) return;
    const data = event.data;
    if (!data) return;

    if (data.type === "rx-frame") {
      framesSeen += 1;
      const frame = data.frame;

      if (frame.kind === "ack") {
        return;
      }

      if (frame.kind === "compact-text") {
        try {
          const raw = frame.compressed ? safeInflate(frame.payload) : frame.payload;
          const text = utf8Decode(raw);
          const digest = sha256Hex(raw);
          const ackTag = computeAcousticAckTag(raw);
          const now = Date.now();
          framesDecoded += 1;
          clearHintOnSuccess();
          emitStats();

          if (
            lastCompactText &&
            lastCompactText.sha256 === digest &&
            now - lastCompactText.lastAt < COMPACT_DEDUPE_WINDOW_MS
          ) {
            lastCompactText = { sha256: digest, lastAt: now };
            return;
          }
          lastCompactText = { sha256: digest, lastAt: now };

          const payload: DecodedPayload = {
            metadata: {
              kind: "text",
              mime: "text/plain",
              createdAt: now,
              originalBytes: raw.byteLength,
              compressedBytes: frame.payload.byteLength,
              compression: frame.compressed ? "deflate" : "none",
              encrypted: false,
            },
            data: raw,
            sha256: digest,
            text,
          };
          handlers.onPayload?.(payload, nextLocalMsgId(), ackTag);
        } catch {
          framesFailed += 1;
          emitStats();
        }
        return;
      }

      if (frame.kind === "chunk") {
        const res = chunkAssembler.ingest(frame.payload);
        if (!res) {
          framesFailed += 1;
          emitStats();
          return;
        }
        framesDecoded += 1;
        clearHintOnSuccess();
        emitStats();
        if (res.kind === "complete") {
          const ackTag = computeAcousticAckTag(res.data);
          handlers.onEnvelope?.(res.data, res.msgId, ackTag);
        } else {
          handlers.onProgress?.({
            msgId: res.msgId,
            received: res.received,
            required: res.total,
          });
        }
        return;
      }

      if (frame.kind === "single") {
        framesDecoded += 1;
        clearHintOnSuccess();
        emitStats();
        const ackTag = computeAcousticAckTag(frame.payload);
        handlers.onEnvelope?.(frame.payload, nextLocalMsgId(), ackTag);
        return;
      }

      const res = fountainAssembler.ingest(frame.payload);
      if (res.kind === "complete") {
        framesDecoded += 1;
        clearHintOnSuccess();
        emitStats();
        const ackTag = computeAcousticAckTag(res.data);
        handlers.onEnvelope?.(res.data, res.msgId, ackTag);
      } else if (res.kind === "progress") {
        framesDecoded += 1;
        clearHintOnSuccess();
        emitStats();
        handlers.onProgress?.({
          msgId: res.msgId,
          received: res.received,
          required: res.required,
        });
      } else if (res.kind === "error") {
        framesFailed += 1;
        emitStats();
      }
      return;
    }

    if (data.type === "error") {
      handlers.onError?.(`声音接收异常：${data.message}`);
    }
  };

  worker.onerror = (event: ErrorEvent) => {
    if (stopped) return;
    handlers.onError?.(`声音接收异常：${event.message || "未知错误"}`);
  };

  let workerInitialized = false;
  const capture = new MicCapture({
    spectrumIntervalMs: 180,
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
      if (stopped || bgDiagnosed || framesDecoded > 0) return;
      bgSnapshots.push(snapshot);
      if (bgSnapshots.length >= BG_DIAGNOSIS_SNAPSHOTS) {
        bgDiagnosed = true;
        const diagnosis = diagnoseUltrasonicHardware(bgSnapshots, capture.sampleRate);
        bgSnapshots.length = 0;
        if (
          diagnosis.status === "high-freq-filtered" ||
          diagnosis.status === "low-sample-rate" ||
          diagnosis.status === "silent-mic"
        ) {
          hintShown = true;
          handlers.onHardwareHint?.(MIC_FALLBACK_HINT);
        }
      }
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
      bgSnapshots.length = 0;
      await capture.stop().catch(() => undefined);
      try {
        const disposeMsg: AcousticWorkerRequest = { type: "dispose-rx" };
        worker.postMessage(disposeMsg);
      } catch {
        /* worker may already be gone */
      }
      worker.terminate();
      chunkAssembler.reset();
      fountainAssembler.reset();
    },
  };
}

/* ------------------------------------------------------------------ *
 * Optical QR TX (uqr + Path2D OpticalTransmitter + WakeLock)
 * ------------------------------------------------------------------ */

export interface StartOpticalSendOptions {
  readonly onProgress?: (progress: OpticalTxProgress) => void;
  readonly onError?: (message: string) => void;
}

const DEFAULT_OPTICAL_DENSITY = "balanced" as const;

async function buildOpticalFrames(packed: PackedPayload): Promise<string[]> {
  const preset = OPTICAL_DENSITIES[DEFAULT_OPTICAL_DENSITY];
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
  options: StartOpticalSendOptions = {},
): Promise<OpticalSendController> {
  const packed = lookupPayload(prepared);
  const preset = OPTICAL_DENSITIES[DEFAULT_OPTICAL_DENSITY];
  const frames = await buildOpticalFrames(packed);

  const wakeLock = new WakeLockManager();
  void wakeLock.acquire();

  const transmitter = new OpticalTransmitter(canvas);
  let stopped = false;

  transmitter.start(frames, {
    density: DEFAULT_OPTICAL_DENSITY,
    fps: preset.targetFps,
    ecc: preset.ecc,
    border: preset.border,
    onFrame: (ev) => {
      if (stopped) return;
      options.onProgress?.({
        frameIndex: ev.frameIndex,
        frameCount: ev.frameCount,
        cycle: ev.cycle,
        staticMode: ev.staticMode,
      });
    },
    onError: (err) => {
      stopped = true;
      void wakeLock.release();
      options.onError?.(err.message);
    },
  });

  return {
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

/* ------------------------------------------------------------------ *
 * Optical QR RX (Camera + OpticalScanner + FountainAssembler + WakeLock)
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

  let latestMsgId = 0;
  let latestReceived = 0;
  let latestRequired = 0;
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
        latestRequired = m.fountain?.sourceSymbols ?? Math.max(1, m.chunks);
      } else if (ingestEvent.kind === "progress") {
        latestMsgId = ingestEvent.msgId;
        latestReceived = ingestEvent.received;
        if (ingestEvent.total > 0) latestRequired = ingestEvent.total;
      } else if (ingestEvent.kind === "complete") {
        const m = ingestEvent.message.manifest;
        latestMsgId = m.msgId;
        latestReceived = latestRequired || 1;
        latestRequired = latestRequired || 1;
        handlers.onEnvelope?.(ingestEvent.message.data, m.msgId);
      }
    },
    onTelemetry: (telemetry) => {
      if (stopped) return;
      handlers.onTelemetry?.({
        msgId: latestMsgId,
        received: latestReceived,
        required: latestRequired,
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

  await scanner.start();

  return {
    get capabilities() {
      return session.capabilities;
    },
    get activeDeviceId() {
      return session.deviceId;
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
  const sampleText = "SD-OK!";
  const rawBytes = utf8Encode(sampleText);
  const expectedSha256 = sha256Hex(rawBytes);
  const packetsSent = 1;

  try {
    await yieldToBrowser();
    const profileId = DEFAULT_ACOUSTIC_PROFILE;
    const profileSpec = ACOUSTIC_PROFILES[profileId];

    const tx = await UltrasonicTransmitter.create({ sampleRate: 48_000 });
    await yieldToBrowser();

    const pcm = tx.encodeFrame(
      { kind: "compact-text", payload: rawBytes, compressed: false },
      { profile: profileId, volume: profileSpec.defaultVolume },
    );
    const leakage = measureAudibleLeakageDb(pcm, 48_000, 17_500);
    const worstLeakageDbc = leakage.leakageDbc;

    const rx = await UltrasonicReceiver.create({
      sampleRate: 48_000,
      profiles: [profileId],
    });
    const decodedFrames: DecodedAcousticFrame[] = [];
    try {
      const chunkSize = 4096;
      for (let offset = 0; offset < pcm.length; offset += chunkSize) {
        const end = Math.min(pcm.length, offset + chunkSize);
        decodedFrames.push(...rx.feed(pcm.subarray(offset, end)));
      }
      decodedFrames.push(...rx.flush());
    } finally {
      rx.dispose();
    }

    const hit = decodedFrames.find((f) => f.kind === "compact-text");
    const packetsDecoded = hit ? 1 : 0;

    if (!hit) {
      return {
        pass: false,
        transport: "acoustic",
        packetsSent,
        packetsDecoded,
        bytes: 0,
        durationMs: Math.round(performance.now() - startedAt),
        leakageDbc: Number(worstLeakageDbc.toFixed(1)),
        detail: "未能解码自检信号，请重试。",
      };
    }

    const recoveredRaw = hit.compressed ? safeInflate(hit.payload) : hit.payload;
    const recoveredText = utf8Decode(recoveredRaw);
    const recoveredSha256 = sha256Hex(recoveredRaw);
    const matchesText = recoveredText === sampleText && recoveredSha256 === expectedSha256;
    const isSilent = worstLeakageDbc <= -70;
    const pass = matchesText && isSilent;

    return {
      pass,
      transport: "acoustic",
      packetsSent,
      packetsDecoded,
      bytes: recoveredRaw.byteLength,
      durationMs: Math.round(performance.now() - startedAt),
      sha256: recoveredSha256,
      leakageDbc: Number(worstLeakageDbc.toFixed(1)),
      detail: pass
        ? "声音通道自检通过 · 静音与校验正常"
        : `声音自检异常（内容一致=${String(matchesText)}，静音达标=${String(isSilent)}）`,
    };
  } catch (error: unknown) {
    return {
      pass: false,
      transport: "acoustic",
      packetsSent,
      packetsDecoded: 0,
      bytes: 0,
      durationMs: Math.round(performance.now() - startedAt),
      detail: `声音自检失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function runOpticalLoopback(): Promise<LoopbackReport> {
  const startedAt = performance.now();
  const sampleText =
    "SonicDrop 2.0 Optical Loopback Self-Test\n" +
    "Balanced optical verification sample payload.\n".repeat(28);
  try {
    await ensureRaptorQ();
    await ensureBrowserZXing();

    const packed = await packPayload({ kind: "text", text: sampleText, name: "optical-test.txt" });
    const preset = OPTICAL_DENSITIES[DEFAULT_OPTICAL_DENSITY];
    const message = await FountainMessage.fromEnvelope(packed.bytes, {
      mtu: preset.mtu,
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
        ecc: preset.ecc,
        border: preset.border,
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
        detail: `仅识别 ${packetsDecoded}/${packets.length} 帧，未能重组完整消息。`,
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
        ? `扫码通道自检通过（${packetsDecoded}/${packets.length} 帧校验一致）`
        : "扫码重组后校验不一致。",
    };
  } catch (error: unknown) {
    return {
      pass: false,
      transport: "optical",
      packetsSent: 0,
      packetsDecoded: 0,
      bytes: 0,
      durationMs: Math.round(performance.now() - startedAt),
      detail: `扫码自检失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
