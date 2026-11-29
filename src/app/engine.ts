import QRCode from "qrcode";
import jsQR from "jsqr";
// Vendored: upstream defaults its worker loader to a jsDelivr CDN, which would
// break the offline/no-network promise. See src/vendor/browser-image-compression.js.
import imageCompression from "../vendor/browser-image-compression.js";
import { encodeFrame, MODEM, PacketReceiver, type BandId } from "../core/modem";
import { sha256Hex, utf8Decode } from "../core/protocol";
import {
  FOUNTAIN_TYPE_SYMBOL,
  FountainAssembler,
  FountainMessage,
  packetMeta,
} from "../core/fountain";
import { decodeQrTextToPacket, encodePacketToQrText } from "../core/optical";
import { impair } from "../core/channel";
import { MicCapture } from "../audio/capture";
import { SoundPlayer, primeAudio as primeAudioContext, playAudibleCheck as playAudibleCheckTone } from "../audio/player";
import type {
  CompressResult,
  IncomingComplete,
  LightReceiveHandlers,
  LightSendController,
  LoopbackReport,
  OpticalProgress,
  PreparedMessage,
  ReceiveController,
  ReceiveHandlers,
  ReceivedManifest,
  SendProgress,
  SoundSendController,
  TransferKind,
  Transport,
} from "./types";
import {
  MAX_MESSAGE_BYTES,
  SOUND_MAX_BYTES,
  clamp,
  formatCameraError,
  formatMicError,
  randomId,
} from "./util";

/* ------------------------------------------------------------------ *
 * Registry: components only see PreparedMessage, core objects stay here.
 * ------------------------------------------------------------------ */

interface TransferMessage {
  manifest: import("../core/protocol").Manifest;
  packets(): Uint8Array[];
  schedule(opts?: { repeatManifestEvery?: number }): Uint8Array[];
}

interface RegistryEntry {
  message: TransferMessage;
  schedule: Uint8Array[];
}

const registry = new Map<string, RegistryEntry>();

function frameDurationSec(): number {
  const fallback = MODEM.frameSamples / MODEM.sampleRate;
  return Number.isFinite(MODEM.frameDurationSec) && MODEM.frameDurationSec > 0
    ? MODEM.frameDurationSec
    : fallback;
}

function register(message: TransferMessage): PreparedMessage {
  const id = randomId("msg");
  const schedule = message.schedule({ repeatManifestEvery: 4 });
  registry.set(id, { message, schedule });
  while (registry.size > 4) {
    const oldest = registry.keys().next().value;
    if (oldest === undefined) break;
    registry.delete(oldest);
  }
  const manifest = message.manifest;
  return {
    id,
    kind: manifest.kind,
    name: manifest.name,
    mime: manifest.mime,
    size: manifest.size,
    text: manifest.text,
    sha256: manifest.sha256,
    packetCount: message.packets().length,
    scheduledCount: schedule.length,
    createdAt: manifest.createdAt,
  };
}

function lookup(prepared: PreparedMessage): RegistryEntry {
  const entry = registry.get(prepared.id);
  if (!entry) {
    throw new Error("消息已过期，请重新输入或选择文件。");
  }
  return entry;
}

/** Release a prepared message once the UI discards it (clears memory early). */
export function forget(prepared: PreparedMessage): void {
  registry.delete(prepared.id);
}

function abortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export interface StartReceiveOptions {
  /** Aborted by the owning component on unmount/stop while a permission prompt is open. */
  signal?: AbortSignal;
}

/* ------------------------------------------------------------------ *
 * Preparation
 * ------------------------------------------------------------------ */

/**
 * Must be called synchronously from the click/paste handler before awaiting.
 * Unlocks the shared 48 kHz AudioContext so playback started after file
 * reading or compression is not blocked by autoplay policies.
 */
export function primeAudio(): void {
  primeAudioContext();
}

/** Play the audible output-check tone. See `src/audio/tone.ts` for the caveat. */
export function playAudibleCheck() {
  return playAudibleCheckTone();
}

/**
 * Per-transport ceiling. Sound cannot finish anything close to 4 MiB (512 KiB
 * is already ~1 hour of uninterrupted playback), so it is capped lower and the
 * error tells the user to switch transports instead of letting them start a
 * transfer that cannot complete.
 */
function assertWithinTransportLimit(bytes: number, transport: Transport): void {
  if (bytes > MAX_MESSAGE_BYTES) {
    throw new Error(`内容 ${Math.round(bytes / 1024)} KiB，超过 4 MiB 上限。`);
  }
  if (transport === "sound" && bytes > SOUND_MAX_BYTES) {
    throw new Error(
      `声音传输单条上限 512 KiB（当前 ${Math.round(bytes / 1024)} KiB）。更大的内容请用「光码」发送。`,
    );
  }
}

export async function prepareText(
  text: string,
  options: { name?: string; transport?: Transport } = {},
): Promise<PreparedMessage> {
  if (!text) throw new Error("请先输入或粘贴文本。");
  const bytes = new TextEncoder().encode(text).byteLength;
  assertWithinTransportLimit(bytes, options.transport ?? "sound");
  const message = await FountainMessage.fromText(text, options);
  return register(message);
}

export async function prepareBytes(
  kind: "file" | "image",
  data: Uint8Array,
  meta: { name: string; mime: string; transport?: Transport },
): Promise<PreparedMessage> {
  assertWithinTransportLimit(data.byteLength, meta.transport ?? "sound");
  const message = await FountainMessage.fromBytes(kind, data, meta);
  return register(message);
}

export async function compressImage(
  file: File,
  options: { maxDimension?: number; quality?: number } = {},
): Promise<CompressResult> {
  const original = new Uint8Array(await file.arrayBuffer());
  try {
    const compressed = await imageCompression(file, {
      maxWidthOrHeight: options.maxDimension ?? 2048,
      initialQuality: options.quality ?? 0.8,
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
    /* Compression is best-effort; fall back to the original bytes. */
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

export function estimateSoundDuration(scheduledCount: number): number {
  return scheduledCount * frameDurationSec();
}

export function estimateOpticalDuration(scheduledCount: number, fps: number): number {
  return scheduledCount / clamp(fps, 3, 12);
}

/* ------------------------------------------------------------------ *
 * Sound sender
 * ------------------------------------------------------------------ */

export interface SoundSendHandlers {
  onProgress?: (progress: SendProgress) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
}

export function startSoundSend(
  prepared: PreparedMessage,
  handlers: SoundSendHandlers = {},
  options: { band?: BandId } = {},
): SoundSendController {
  const entry = lookup(prepared);
  const { schedule } = entry;
  const band = options.band ?? MODEM.defaultBand;
  const symbolTotal = entry.message.manifest.fountain?.symbols ?? 0;
  let symbolOrdinal = 0;
  const headers = schedule.map((packet) => {
    const meta = packetMeta(packet);
    if (!meta || meta.version !== 2 || symbolTotal === 0) return meta;
    if (packet[3] === FOUNTAIN_TYPE_SYMBOL) symbolOrdinal += 1;
    return { ...meta, seq: symbolOrdinal, total: symbolTotal };
  });
  const durationSec = estimateSoundDuration(schedule.length);
  const player = new SoundPlayer();
  const perFrame = frameDurationSec();

  try {
    player.play(
      {
        total: schedule.length,
        durationSec: perFrame,
        frame: (index) => encodeFrame(schedule[index]!, band),
      },
      {
        loop: true,
        onProgress: (progress) => {
          const header = headers[progress.index];
          handlers.onProgress?.({
            packetIndex: progress.index,
            scheduledCount: schedule.length,
            cycle: progress.cycle,
            seq: header?.seq ?? 0,
            total: header?.total ?? 0,
            elapsedSec: progress.elapsedSec,
            durationSec,
          });
        },
        onEnded: () => handlers.onEnded?.(),
        onError: (error) => handlers.onError?.(error.message),
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    handlers.onError?.(message);
    throw error;
  }

  return {
    pause: () => player.pause(),
    resume: () => player.resume(),
    stop: () => player.stop(),
    get paused() {
      return player.paused;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Ingest bridge shared by both receivers
 * ------------------------------------------------------------------ */

function toReceivedManifest(manifest: {
  msgId: number;
  kind: TransferKind;
  name: string;
  mime: string;
  size: number;
  chunks: number;
  createdAt: number;
  sha256: string;
}): ReceivedManifest {
  return {
    msgId: manifest.msgId,
    kind: manifest.kind,
    name: manifest.name,
    mime: manifest.mime,
    size: manifest.size,
    total: manifest.chunks,
    createdAt: manifest.createdAt,
    sha256: manifest.sha256,
  };
}

function ingestPacket(
  assembler: FountainAssembler,
  packet: Uint8Array,
  handlers: ReceiveHandlers,
  onScan?: (info: { msgId: number; seq: number; total: number; duplicate: boolean }) => void,
): void {
  const header = packetMeta(packet);
  let event: ReturnType<FountainAssembler["ingest"]> = null;
  try {
    event = assembler.ingest(packet);
  } catch (error) {
    // A malformed packet must cost one packet, not the whole receive session.
    // Without this, a wasm trap inside the decoder escapes into
    // `worker.onmessage` / the light scan loop, which then stops for good.
    // Deliberately NOT routed to handlers.onError: that channel means "fatal
    // session error" and both transports react by tearing down capture.
    if (typeof console !== "undefined") {
      console.warn("dropped undecodable packet", error);
    }
    return;
  }
  const duplicate = event?.kind === "duplicate";

  if (onScan && header) {
    onScan({ msgId: header.msgId, seq: header.seq, total: header.total, duplicate });
  }

  if (!event) return;
  switch (event.kind) {
    case "manifest":
      handlers.onManifest?.(toReceivedManifest(event.manifest));
      break;
    case "progress":
      handlers.onProgress?.({
        msgId: event.msgId,
        received: event.received,
        total: event.total,
      });
      break;
    case "complete":
      handlers.onComplete?.({
        manifest: toReceivedManifest(event.message.manifest),
        data: event.message.data,
      });
      break;
    case "duplicate":
      break;
    case "error":
      if (event.reason === "hash-mismatch") {
        handlers.onError?.("校验失败：收到的数据已损坏，请继续等待重传。");
      } else if (event.reason === "too-large") {
        handlers.onError?.("对方发送的消息超过 4 MiB 上限，已拒绝。");
      } else if (event.reason === "invalid-manifest") {
        handlers.onError?.("收到无效的消息清单，已忽略。");
      }
      break;
  }
}

/* ------------------------------------------------------------------ *
 * Sound receiver (mic -> worker -> assembler)
 * ------------------------------------------------------------------ */

interface WorkerPacketMessage {
  type: "packet";
  payload: Uint8Array;
}
interface WorkerStatsMessage {
  type: "stats";
  stats: { framesSeen: number; framesDecoded: number; framesFailed: number; bufferedSamples: number };
}
interface WorkerErrorLike {
  type: "frame-error" | "error";
  reason: string;
}
type WorkerOutbound = WorkerPacketMessage | WorkerStatsMessage | WorkerErrorLike;

export async function startSoundReceive(
  handlers: ReceiveHandlers = {},
  options: StartReceiveOptions = {},
): Promise<ReceiveController> {
  const { signal } = options;
  if (signal?.aborted) throw abortError();
  let worker: Worker;
  try {
    worker = new Worker(new URL("../workers/demod.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error) {
    throw new Error(
      `无法启动解码线程：${error instanceof Error ? error.message : String(error)}。请刷新页面重试。`,
    );
  }

  const assembler = new FountainAssembler();

  worker.onmessage = (event: MessageEvent<WorkerOutbound>) => {
    const data = event.data;
    if (!data) return;
    if (data.type === "packet" && data.payload instanceof Uint8Array) {
      ingestPacket(assembler, data.payload, handlers);
      return;
    }
    if (data.type === "stats") {
      handlers.onStats?.({
        framesSeen: data.stats.framesSeen,
        framesDecoded: data.stats.framesDecoded,
        framesFailed: data.stats.framesFailed,
      });
      return;
    }
    if (data.type === "error") {
      handlers.onError?.(`解码线程异常：${data.reason}`);
    }
    // "frame-error" is expected while searching for a signal; stay quiet.
  };

  worker.onerror = (event: ErrorEvent) => {
    handlers.onError?.(`解码线程异常：${event.message || "未知错误"}`);
  };

  const capture = new MicCapture({
    onSamples: (samples) => {
      // Structured clone keeps the caller's buffer intact; 4 KB blocks are cheap.
      worker.postMessage({ type: "push", samples });
    },
    onLevel: (level) => handlers.onLevel?.(level),
    onError: (error) => handlers.onError?.(formatMicError(error)),
  });

  try {
    await capture.start();
  } catch (error) {
    worker.terminate();
    throw new Error(formatMicError(error));
  }

  // The component may have unmounted while the permission prompt was open.
  if (signal?.aborted) {
    await capture.stop().catch(() => undefined);
    worker.terminate();
    throw abortError();
  }

  let stopped = false;
  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await capture.stop().catch(() => undefined);
      try {
        worker.postMessage({ type: "reset" });
      } catch {
        /* worker may already be gone */
      }
      worker.terminate();
    },
  };
}

/* ------------------------------------------------------------------ *
 * Light (QR) sender
 * ------------------------------------------------------------------ */

const QR_OPTIONS = {
  errorCorrectionLevel: "L" as const,
  margin: 2,
  color: { dark: "#07111f", light: "#ffffff" },
};

export interface LightSendHandlers {
  onProgress?: (progress: OpticalProgress) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
}

function drawQr(canvas: HTMLCanvasElement, text: string, pixelWidth: number): Promise<void> {
  return QRCode.toCanvas(canvas, text, {
    ...QR_OPTIONS,
    width: pixelWidth,
  }).then(() => {
    // qrcode sets inline pixel dimensions; let the stylesheet size the card.
    canvas.style.removeProperty("width");
    canvas.style.removeProperty("height");
  });
}

export function startLightSend(
  canvas: HTMLCanvasElement,
  prepared: PreparedMessage,
  fps: number,
  handlers: LightSendHandlers = {},
): LightSendController {
  const { schedule } = lookup(prepared);
  // v2 packets carry no per-packet seq/total (the header has no room for it),
  // so derive them the same way the sound sender does. Without this the light
  // path reports "第 0/— 个数据块" for the whole transfer.
  const symbolTotal = prepared.packetCount > 0 ? prepared.packetCount - 1 : 0;
  let symbolOrdinal = 0;
  const headers = schedule.map((packet) => {
    const meta = packetMeta(packet);
    if (!meta || meta.version !== 2) return meta;
    if (packet[3] === FOUNTAIN_TYPE_SYMBOL) symbolOrdinal += 1;
    return { ...meta, seq: symbolOrdinal, total: symbolTotal };
  });
  const safeFps = clamp(Math.round(fps), 3, 12);
  const intervalMs = 1000 / safeFps;
  // Render at the displayed size × DPR instead of a fixed 8× scale. This keeps
  // each module an integer-ish number of device pixels after the browser's
  // (smooth) CSS downscale, which is far more camera-friendly than a large
  // nearest-neighbour reduction.
  const cssWidth = canvas.clientWidth || canvas.parentElement?.clientWidth || 440;
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1;
  const qrWidth = Math.max(320, Math.min(1200, Math.round(cssWidth * dpr)));

  let index = 0;
  let cycle = 0;
  let stopped = false;
  let rendering = false;
  let timer: number | null = null;

  const tick = (): void => {
    if (stopped || rendering) return;
    rendering = true;
    const packet = schedule[index];
    const header = headers[index];
    if (!packet) {
      stopped = true;
      if (timer !== null) window.clearInterval(timer);
      handlers.onEnded?.();
      return;
    }
    const text = encodePacketToQrText(packet);
    void drawQr(canvas, text, qrWidth)
      .then(() => {
        if (stopped) return;
        handlers.onProgress?.({
          packetIndex: index,
          scheduledCount: schedule.length,
          cycle,
          seq: header?.seq ?? 0,
          total: header?.total ?? 0,
          fps: safeFps,
        });
        index += 1;
        if (index >= schedule.length) {
          index = 0;
          cycle += 1;
        }
      })
      .catch((error: unknown) => {
        stopped = true;
        if (timer !== null) window.clearInterval(timer);
        timer = null;
        handlers.onError?.(`无法绘制二维码：${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        rendering = false;
      });
  };

  tick();
  timer = window.setInterval(tick, intervalMs);

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    },
  };
}

export async function renderQrPlaceholder(canvas: HTMLCanvasElement): Promise<void> {
  try {
    await QRCode.toCanvas(canvas, "SonicDrop · 声传", {
      ...QR_OPTIONS,
      width: 640,
    });
    canvas.style.removeProperty("width");
    canvas.style.removeProperty("height");
  } catch {
    /* Decorative only. */
  }
}

/* ------------------------------------------------------------------ *
 * Light (QR) receiver
 * ------------------------------------------------------------------ */

export async function startLightReceive(
  video: HTMLVideoElement,
  handlers: LightReceiveHandlers = {},
  options: StartReceiveOptions = {},
): Promise<ReceiveController> {
  const { signal } = options;
  if (signal?.aborted) throw abortError();
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("当前浏览器不支持摄像头访问，请使用最新版 Chrome / Edge / Safari。");
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        // Cap the capture rate at what the scan loop can actually consume.
        // Without this the sensor runs flat out and the phone warms up for
        // frames that are thrown away.
        frameRate: { ideal: 30, max: 30 },
      },
    });
  } catch (error) {
    throw new Error(formatCameraError(error));
  }

  if (signal?.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    throw abortError();
  }

  video.muted = true;
  video.srcObject = stream;
  try {
    await video.play();
  } catch {
    // Muted autoplay is allowed everywhere we target; decode can still read frames.
  }

  if (signal?.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    throw abortError();
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error("无法创建画布用于二维码识别，请更换浏览器。");
  }

  const assembler = new FountainAssembler();
  let stopped = false;
  let released = false;
  let timer: number | null = null;
  let frameBuffer: ImageData | null = null;
  let lastText = "";

  // Idempotent resource release. Kept separate from `stopped` so an error in
  // the scan loop (which sets stopped) can still tear the camera down.
  const release = (): void => {
    if (released) return;
    released = true;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    try {
      stream.getTracks().forEach((track) => track.stop());
    } catch {
      /* ignore */
    }
    try {
      video.srcObject = null;
    } catch {
      /* ignore */
    }
  };

  const scanFrame = (): void => {
    if (stopped) return;
    timer = null;
    try {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
        const width = Math.max(1, Math.round(video.videoWidth * scale));
        const height = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        ctx.drawImage(video, 0, 0, width, height);
        // One reusable buffer: drawImage already resized the frame, and jsQR
        // only reads from `data`, so we copy pixels in instead of allocating a
        // fresh ~2.7 MB ImageData on every scan tick.
        if (!frameBuffer || frameBuffer.width !== width || frameBuffer.height !== height) {
          frameBuffer = ctx.createImageData(width, height);
        }
        frameBuffer.data.set(ctx.getImageData(0, 0, width, height).data);
        const frame = frameBuffer;
        // jsQR is far more reliable than ZXing's JS detector on dense QR codes
        // (measured: full 1337-byte packets decode down to ~725 px under blur+noise).
        const result = jsQR(frame.data, width, height, { inversionAttempts: "dontInvert" });
        const text = result?.data;
        if (text && text !== lastText) {
          lastText = text;
          const packet = decodeQrTextToPacket(text);
          if (packet) {
            ingestPacket(assembler, packet, handlers, (info) => {
              handlers.onScan?.({
                msgId: info.msgId,
                seq: info.seq,
                total: info.total,
                duplicate: info.duplicate,
              });
            });
          }
        }
      }
    } catch (error) {
      stopped = true;
      release();
      handlers.onError?.(error instanceof Error ? error.message : String(error));
      return;
    }
    timer = window.setTimeout(scanFrame, 80);
  };
  timer = window.setTimeout(scanFrame, 0);

  return {
    stop: async () => {
      stopped = true;
      release();
    },
  };
}

/* ------------------------------------------------------------------ *
 * Self-tests (no speaker / microphone / camera involved)
 * ------------------------------------------------------------------ */

function selfTestText(): string {
  return (
    "SonicDrop 声传 · 自检 LOOPBACK\n" +
    "The quick brown fox jumps over the lazy dog 0123456789\n".repeat(30) +
    "回环测试结束。"
  );
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export async function runLoopback(
  options: { snrDb?: number; band?: BandId } = {},
): Promise<LoopbackReport> {
  const startedAt = nowMs();
  const snrDb = options.snrDb ?? 18;
  const bands: BandId[] = options.band ? [options.band] : ["standard", "compat"];
  const bandLabels: Record<BandId, string> = { standard: "16–19 kHz", compat: "12–15 kHz" };
  let packetsSent = 0;
  try {
    const text = selfTestText();
    const message = await FountainMessage.fromText(text);
    const packets = message.packets();
    packetsSent = packets.length * bands.length;

    // Let the browser paint the self-test spinner and answer input while the
    // CPU-heavy encode/impair/decode loop runs.
    const yieldToBrowser = () => new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
    const perBand: { band: BandId; decoded: number; complete: IncomingComplete | null }[] = [];
    let packetsDecoded = 0;

    for (const band of bands) {
      const decodedPayloads: Uint8Array[] = [];
      const receiver = new PacketReceiver({
        band,
        onPacket: (payload: Uint8Array) => {
          decodedPayloads.push(payload);
        },
      });

      for (const packet of packets) {
        await yieldToBrowser();
        const frame = encodeFrame(packet, band);
        const noisy = impair(frame, {
          snrDb,
          gain: 0.85,
          clip: 0.999,
          seed: 0x50_11_c5,
          band: band === "compat" ? [12_000, 15_000] : [16_000, 19_000],
        });
        receiver.push(noisy);
      }
      // Flush the streaming detector with a short tail of silence.
      receiver.push(new Float32Array(4_800));

      const assembler = new FountainAssembler();
      let complete: IncomingComplete | null = null;
      for (const payload of decodedPayloads) {
        const event = assembler.ingest(payload);
        if (event?.kind === "complete") {
          complete = {
            manifest: toReceivedManifest(event.message.manifest),
            data: event.message.data,
          };
        }
      }
      packetsDecoded += decodedPayloads.length;
      perBand.push({ band, decoded: decodedPayloads.length, complete });
    }

    const expectedSha = sha256Hex(new TextEncoder().encode(text));
    const bandPass = perBand.map(({ decoded, complete }) => {
      const decodedText = complete ? utf8Decode(complete.data) : "";
      return (
        Boolean(complete) &&
        complete!.manifest.sha256 === expectedSha &&
        decodedText === text &&
        decoded >= packets.length
      );
    });
    const pass = bandPass.every(Boolean);

    const detail = pass
      ? `${bands.map((b) => `${bandLabels[b]} ${packets.length}/${packets.length}`).join(" · ")} 个数据包解码成功，SHA-256 校验一致（${snrDb} dB AWGN，无扬声器/麦克风）。`
      : `只收到 ${perBand
          .map(({ band, decoded }) => `${bandLabels[band]} ${decoded}/${packets.length}`)
          .join(" · ")} 个数据包，未能完整还原消息。`;

    return {
      pass,
      transport: "sound",
      packetsSent,
      packetsDecoded,
      bytes: message.manifest.size,
      durationMs: Math.round(nowMs() - startedAt),
      snrDb,
      sha256: expectedSha,
      detail,
    };
  } catch (error) {
    return {
      pass: false,
      transport: "sound",
      packetsSent,
      packetsDecoded: 0,
      bytes: 0,
      durationMs: Math.round(nowMs() - startedAt),
      snrDb,
      detail: `自检失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function runLightLoopback(): Promise<LoopbackReport> {
  const startedAt = nowMs();
  let packetsSent = 0;
  try {
    const text = selfTestText();
    const message = await FountainMessage.fromText(text);
    const packets = message.packets();
    packetsSent = packets.length;

    const source = document.createElement("canvas");
    const frame = document.createElement("canvas");
    frame.width = 900;
    frame.height = 900;
    const frameCtx = frame.getContext("2d", { willReadFrequently: true });
    if (!frameCtx) throw new Error("无法创建二维码自检画布。");
    const assembler = new FountainAssembler();
    let noiseState = 0x5d0c0de;

    const decodeFrame = (): string | null => {
      const image = frameCtx.getImageData(0, 0, frame.width, frame.height);
      return jsQR(image.data, frame.width, frame.height, { inversionAttempts: "dontInvert" })?.data ?? null;
    };

    const renderForCamera = async (qrText: string): Promise<void> => {
      await QRCode.toCanvas(source, qrText, { ...QR_OPTIONS, scale: 10 });
      frameCtx.fillStyle = "#ffffff";
      frameCtx.fillRect(0, 0, frame.width, frame.height);
      // Mild blur + sensor noise approximates a phone camera looking at a screen.
      frameCtx.filter = "blur(0.8px)";
      frameCtx.drawImage(source, 0, 0, frame.width, frame.height);
      frameCtx.filter = "none";
      const image = frameCtx.getImageData(0, 0, frame.width, frame.height);
      for (let i = 0; i < image.data.length; i += 4) {
        noiseState = (noiseState * 1664525 + 1013904223) >>> 0;
        const n = (((noiseState >>> 24) - 128) / 128) * 5;
        for (let c = 0; c < 3; c++) {
          const idx = i + c;
          image.data[idx] = Math.max(0, Math.min(255, image.data[idx]! + n));
        }
      }
      frameCtx.putImageData(image, 0, 0);
    };

    let decodedCount = 0;
    let complete: IncomingComplete | null = null;
    // QR generation/decoding is CPU-heavy. Promise microtasks alone never let
    // the browser paint or process input, which made the self-test button look
    // hung for 15 s. Yield a real task between frames.
    const yieldToBrowser = () => new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));

    for (const packet of packets) {
      await yieldToBrowser();
      const qrText = encodePacketToQrText(packet);
      await renderForCamera(qrText);
      let scanned = decodeFrame();
      if (scanned !== qrText) {
        // One retry with a fresh independent noise draw; never fall back to a
        // crisp symbol, so PASS really requires the simulated camera path.
        await renderForCamera(qrText);
        scanned = decodeFrame();
      }
      if (scanned !== qrText) continue;
      const decoded = decodeQrTextToPacket(scanned);
      if (!decoded) continue;
      decodedCount += 1;
      const event = assembler.ingest(decoded);
      if (event?.kind === "complete") {
        complete = {
          manifest: toReceivedManifest(event.message.manifest),
          data: event.message.data,
        };
      }
    }

    const expectedSha = sha256Hex(new TextEncoder().encode(text));
    const pass =
      Boolean(complete) &&
      complete!.manifest.sha256 === expectedSha &&
      utf8Decode(complete!.data) === text &&
      decodedCount >= packets.length;

    const detail = pass
      ? `${packets.length}/${packets.length} 帧二维码经模拟相机（模糊+噪声）解码成功，SHA-256 校验一致（无摄像头）。`
      : `仅有 ${decodedCount}/${packets.length} 帧二维码成功解码${
          complete ? "，内容校验不一致" : "，未能还原完整消息"
        }。`;

    return {
      pass,
      transport: "light",
      packetsSent,
      packetsDecoded: decodedCount,
      bytes: message.manifest.size,
      durationMs: Math.round(nowMs() - startedAt),
      sha256: expectedSha,
      detail,
    };
  } catch (error) {
    return {
      pass: false,
      transport: "light",
      packetsSent,
      packetsDecoded: 0,
      bytes: 0,
      durationMs: Math.round(nowMs() - startedAt),
      detail: `光码自检失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
