/**
 * Shared app-level types. This module must stay free of runtime imports from
 * `src/core/**` so presentational components can be unit-tested with the
 * engine mocked out.
 */

export type TransferKind = "text" | "file" | "image";
export type Transport = "sound" | "light";
export type AppMode = "send" | "receive" | "light";
export type LightMode = "send" | "receive";
/** Acoustic band used by the sender. Receivers listen on both. */
export type SoundBand = "standard" | "compat";

export type AudibleCheckStatus = "unchecked" | "failed" | "passed" | "overridden";
export type AudibleToneState =
  | "idle"
  | "playing"
  | "completed"
  | "blocked"
  | "unsupported"
  | "error";

export interface AudibleCheck {
  /** Only an explicit user confirmation sets "passed". */
  status: AudibleCheckStatus;
  /** What the player reported, never proof that the user heard it. */
  tone: AudibleToneState;
  reason: string | null;
}

export interface PreparedMessage {
  /** Opaque handle used by the engine registry. */
  id: string;
  kind: TransferKind;
  name: string;
  mime: string;
  size: number;
  /** Present only for short inline text messages. */
  text?: string;
  sha256: string;
  /** Logical packets (manifest + data chunks). */
  packetCount: number;
  /** One playback cycle, including the periodic manifest repeats. */
  scheduledCount: number;
  createdAt: number;
}

export interface SendProgress {
  packetIndex: number;
  scheduledCount: number;
  cycle: number;
  seq: number;
  total: number;
  elapsedSec: number;
  durationSec: number;
}

export interface OpticalProgress {
  packetIndex: number;
  scheduledCount: number;
  cycle: number;
  seq: number;
  total: number;
  fps: number;
}

export interface ReceiveStats {
  framesSeen: number;
  framesDecoded: number;
  framesFailed: number;
}

export type ReceiveHealthState =
  | "off"
  | "starting"
  | "error"
  | "background"
  | "no-audio"
  | "silent"
  | "signal-no-frame"
  | "decode-failing"
  | "listening"
  | "receiving";

export interface ReceiveHealth {
  state: ReceiveHealthState;
  lastAudioAgeMs: number | null;
  lastFrameAgeMs: number | null;
  lastPacketAgeMs: number | null;
}

export interface ReceivedManifest {
  msgId: number;
  kind: TransferKind;
  name: string;
  mime: string;
  size: number;
  total: number;
  createdAt: number;
  sha256: string;
}

export interface IncomingComplete {
  manifest: ReceivedManifest;
  data: Uint8Array;
}

export interface ReceiveHandlers {
  onLevel?(level: number): void;
  onStats?(stats: ReceiveStats): void;
  onManifest?(manifest: ReceivedManifest): void;
  onProgress?(progress: { msgId: number; received: number; total: number }): void;
  onComplete?(message: IncomingComplete): void;
  /** Fatal session error (not a per-frame decode failure). */
  onError?(message: string): void;
}

export interface LightScanInfo {
  msgId: number;
  seq: number;
  total: number;
  /** True when the same seq was already ingested (QR loop / camera repeat). */
  duplicate: boolean;
}

export interface LightReceiveHandlers extends ReceiveHandlers {
  onScan?(info: LightScanInfo): void;
}

export interface LoopbackReport {
  pass: boolean;
  transport: Transport;
  packetsSent: number;
  packetsDecoded: number;
  bytes: number;
  durationMs: number;
  snrDb?: number;
  sha256?: string;
  detail: string;
}

export interface SoundSendController {
  pause(): void;
  resume(): void;
  stop(): void;
  readonly paused: boolean;
}

export interface LightSendController {
  stop(): void;
}

export interface ReceiveController {
  stop(): Promise<void>;
}

export type IncomingStatus = "receiving" | "complete" | "error";

export interface ReceivedItem {
  id: string;
  msgId: number;
  kind: TransferKind;
  name: string;
  mime: string;
  size: number;
  total: number;
  received: number;
  status: IncomingStatus;
  createdAt: number;
  text?: string;
  blob?: Blob;
  error?: string;
  /**
   * True only when the payload's SHA-256 was checked against the manifest.
   * Every transport path verifies, so this is true for anything surfaced; it
   * exists so the UI can stop claiming "verified" unconditionally.
   */
  verified?: boolean;
}

export interface HistoryItem {
  id: string;
  kind: TransferKind;
  name: string;
  mime: string;
  size: number;
  createdAt: number;
  text?: string;
  blob?: Blob;
}

export interface AppSettings {
  autoCopy: boolean;
  autoCompress: boolean;
  soundBand: SoundBand;
}

export type ToastTone = "success" | "error" | "info";

export interface Toast {
  id: string;
  message: string;
  tone: ToastTone;
}

export interface CompressResult {
  data: Uint8Array;
  name: string;
  mime: string;
  originalSize: number;
  size: number;
  compressed: boolean;
}
