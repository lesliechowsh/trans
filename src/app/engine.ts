/**
 * Unified Trans (光传) Optical Session Engine.
 *
 * Coordinates:
 *  - Off-main-thread payload pipeline (`packPayloadOffThread`, `unpackPayloadOffThread`, `buildOpticalFramesOffThread`, `compressImageFast`)
 *  - Adaptive high-speed optical QR TX/RX (`defaultDecisionEngine`, `OpticalTransmitter`,
 *    `OpticalScanner`, `camera`, `WakeLockManager`, `FountainAssembler`)
 *  - Self-test loopback (`runOpticalLoopback`)
 */

import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import readerWasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
import { defaultDecisionEngine } from "../core/decision";
import {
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
  PassphraseRequiredError,
  WrongPassphraseError,
  detectTextSubkind,
  inspectEnvelope,
  packPayload,
  unpackPayload,
  type PackInput,
  type PackedPayload,
} from "../core/pipeline";
import { utf8Encode } from "../core/protocol/codec";
import type {
  DecodedPayload,
  PayloadKind,
  TextSubkind,
  TransportAdvice,
} from "../core/protocol/types";
import {
  OpticalScanner,
  OpticalTransmitter,
  WakeLockManager,
  buildOpticalFramesOffThread,
  compressImageFast,
  listVideoDevices,
  openCamera,
  packPayloadOffThread,
  setTorch,
  stopCamera,
  switchCamera,
  unpackPayloadOffThread,
  type CameraSession,
} from "../optical";
import type {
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

/** Lightweight optical transport recommendation preview backed by the unified decision engine. */
export function previewTransportAdvice(bytes: number, kind: PayloadKind): TransportAdvice {
  const safeBytes = Math.max(0, bytes);
  const plan = defaultDecisionEngine.decideTransport({
    kind,
    rawBytes: safeBytes,
    wireBytes: safeBytes,
  });
  return {
    recommended: plan.recommended,
    reason: plan.reason,
    opticalDensity: plan.opticalDensity,
    opticalFraming: plan.opticalFraming,
    opticalEtaSec: { ...plan.opticalEtaSec },
  };
}

/** Classify text into URL / OTP / JSON / Code / Plain Text for smart UX chips. */
export function classifyText(text: string): TextSubkind {
  return detectTextSubkind(text);
}

/** Pack text, image, file, or multi-file bundle off-thread into a verified v3 envelope. */
export async function preparePayload(
  input: PackInput,
  options: { passphrase?: string; compress?: boolean } = {},
): Promise<PreparedSendPayload> {
  if (input.kind === "text" && input.text.length === 0) {
    throw new Error("请先输入或粘贴文本内容。");
  }
  const packed = await packPayloadOffThread(input, options);
  if (packed.bytes.length > MAX_MESSAGE_BYTES) {
    throw new Error(`内容大小 ${Math.round(packed.bytes.length / 1024)} KB，超过 4 MB 上限。`);
  }
  const textPreview = input.kind === "text" ? input.text : undefined;
  return registerPayload(packed, textPreview);
}

/**
 * Hardware-accelerated off-thread image compression targeting fast optical
 * transfer (~80 KB default), accepting source photos up to 25 MB.
 */
export async function compressImageFile(
  file: File,
  options: { maxDimension?: number; targetBytes?: number } = {},
): Promise<CompressResult> {
  return compressImageFast(file, file.name, {
    maxEdge: options.maxDimension,
    targetBytes: options.targetBytes,
  });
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
    const payload = await unpackPayloadOffThread(bytes, { passphrase });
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
 * Adaptive Optical QR TX (pipeline.worker.ts + OpticalTransmitter + WakeLock)
 * ------------------------------------------------------------------ */

export interface StartOpticalSendOptions {
  readonly onProgress?: (progress: OpticalTxProgress) => void;
  readonly onError?: (message: string) => void;
}

export async function startOpticalSend(
  canvas: HTMLCanvasElement,
  prepared: PreparedSendPayload,
  options: StartOpticalSendOptions = {},
): Promise<OpticalSendController> {
  const packed = lookupPayload(prepared);
  const viewportWidthPx = typeof window !== "undefined" ? window.innerWidth : undefined;
  const transportPlan = defaultDecisionEngine.decideTransport({
    kind: packed.metadata.kind,
    rawBytes: packed.metadata.originalBytes,
    wireBytes: packed.bytes.length,
    name: packed.metadata.name,
    mime: packed.metadata.mime,
    encrypted: packed.metadata.encrypted,
    viewportWidthPx,
  });
  const density = transportPlan.opticalDensity;
  const preset = OPTICAL_DENSITIES[density];
  const frames = await buildOpticalFramesOffThread(packed, density, 6);

  const wakeLock = new WakeLockManager();
  void wakeLock.acquire();

  const transmitter = new OpticalTransmitter(canvas);
  let stopped = false;

  transmitter.start(frames, {
    density,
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

export interface StartOpticalReceiveOptions {
  readonly signal?: AbortSignal;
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
 * End-to-End Optical Self-Test Loopback (no camera hardware needed)
 * ------------------------------------------------------------------ */

export async function runOpticalLoopback(): Promise<LoopbackReport> {
  const startedAt = performance.now();
  const sampleText =
    "Trans 光传 Optical Loopback Self-Test\n" +
    "Balanced optical verification sample payload.\n".repeat(28);
  try {
    await ensureRaptorQ();
    await ensureBrowserZXing();

    const packed = await packPayload({ kind: "text", text: sampleText, name: "optical-test.txt" });
    const preset = OPTICAL_DENSITIES.balanced;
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

export { utf8Encode };
