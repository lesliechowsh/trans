/**
 * Shared app-level types. This module stays free of runtime imports from
 * `src/core/**` so UI components can be tested cleanly with mocked engines.
 */

import type {
  AcousticProfileId,
  DecodedFileEntry,
  OpticalDensityId,
  PayloadKind,
  PayloadMetadata,
  TextSubkind,
  TransportAdvice,
  TransportKind,
} from "../core/protocol/types";
import type { HardwareDiagnosis, UltrasonicSpectrumSnapshot } from "../audio/spectrum";
import type {
  OpticalCameraCapabilities,
  OpticalCameraDevice,
  OpticalRxEngine,
  QuadPosition,
} from "../optical/types";

export type TransferKind = PayloadKind;
export type AppTab = "send" | "receive";
export type ChannelChoice = "auto" | "acoustic" | "optical";
export type ReceiveMode = "acoustic" | "optical";

export interface PreparedSendPayload {
  /** Opaque handle used by the engine registry. */
  readonly id: string;
  readonly metadata: PayloadMetadata;
  readonly sha256: string;
  readonly advice: TransportAdvice;
  readonly textPreview?: string;
  readonly subkind?: TextSubkind;
}

export interface AcousticTxProgress {
  readonly frameIndex: number;
  readonly frameCount: number;
  readonly cycle: number;
  readonly totalCycles: number | null;
  readonly elapsedSec: number;
  readonly estimatedSec: number;
  readonly profile: AcousticProfileId;
  readonly singleFrame: boolean;
}

export interface OpticalTxProgress {
  readonly frameIndex: number;
  readonly frameCount: number;
  readonly cycle: number;
  readonly fps: number;
  readonly actualFps: number;
  readonly staticMode: boolean;
  readonly density: OpticalDensityId;
  readonly qrVersion: number;
}

export interface AcousticRxProgress {
  readonly msgId: number;
  readonly received: number;
  readonly required: number;
  readonly transferLength: number;
}

export interface OpticalRxProgress {
  readonly msgId: number;
  readonly received: number;
  readonly required: number;
  readonly totalBytes: number;
  readonly bytesPerSec: number;
  readonly fps: number;
  readonly decodeMs: number;
  readonly engine: OpticalRxEngine;
  readonly etaSec: number;
  readonly position: QuadPosition | null;
  readonly videoWidth: number;
  readonly videoHeight: number;
}

export interface ReceiveStats {
  readonly framesSeen: number;
  readonly framesDecoded: number;
  readonly framesFailed: number;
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
  readonly state: ReceiveHealthState;
  readonly lastAudioAgeMs: number | null;
  readonly lastFrameAgeMs: number | null;
  readonly lastPacketAgeMs: number | null;
}

export interface LoopbackReport {
  readonly pass: boolean;
  readonly transport: TransportKind;
  readonly packetsSent: number;
  readonly packetsDecoded: number;
  readonly bytes: number;
  readonly durationMs: number;
  readonly sha256?: string;
  readonly leakageDbc?: number;
  readonly detail: string;
}

export interface AcousticSendController {
  pause(): void;
  resume(): void;
  stop(): void;
  readonly paused: boolean;
}

export interface OpticalSendController {
  setFps(fps: number): void;
  switchDensity(density: OpticalDensityId): Promise<void>;
  pause(): void;
  resume(): void;
  stop(): void;
  readonly paused: boolean;
}

export interface AcousticReceiveController {
  stop(): Promise<void>;
  runHardwareCheck(): Promise<HardwareDiagnosis>;
}

export interface OpticalReceiveController {
  stop(): Promise<void>;
  readonly capabilities: OpticalCameraCapabilities;
  readonly activeDeviceId: string | null;
  readonly engine: OpticalRxEngine;
  listCameras(): Promise<OpticalCameraDevice[]>;
  switchCamera(deviceId: string): Promise<OpticalCameraCapabilities>;
  setTorch(enabled: boolean): Promise<boolean>;
  setZoom(zoom: number): Promise<boolean>;
}

export interface AcousticReceiveHandlers {
  onLevel?(level: number): void;
  onSpectrum?(snapshot: UltrasonicSpectrumSnapshot): void;
  onStats?(stats: ReceiveStats): void;
  onProgress?(progress: AcousticRxProgress): void;
  onEnvelope?(envelopeBytes: Uint8Array, msgId: number): void;
  onError?(message: string): void;
}

export interface OpticalReceiveHandlers {
  onTelemetry?(progress: OpticalRxProgress): void;
  onEnvelope?(envelopeBytes: Uint8Array, msgId: number): void;
  onError?(message: string): void;
}

export type IncomingStatus = "receiving" | "locked" | "complete" | "error";

export interface ReceivedItem {
  readonly id: string;
  readonly msgId: number;
  readonly transport: TransportKind;
  readonly kind: PayloadKind;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly originalBytes: number;
  readonly compressedBytes: number;
  readonly compression: "none" | "deflate";
  readonly encrypted: boolean;
  readonly locked: boolean;
  readonly rawEncrypted?: Uint8Array;
  readonly total: number;
  readonly received: number;
  readonly status: IncomingStatus;
  readonly createdAt: number;
  readonly sha256?: string;
  readonly verified?: boolean;
  readonly text?: string;
  readonly subkind?: TextSubkind;
  readonly blob?: Blob;
  readonly files?: DecodedFileEntry[];
  readonly error?: string;
}

export interface HistoryItem {
  readonly id: string;
  readonly kind: PayloadKind;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly createdAt: number;
  readonly text?: string;
  readonly blob?: Blob;
  readonly fileCount?: number;
  readonly sha256?: string;
  readonly transport?: TransportKind;
}

export interface AppSettings {
  readonly autoCopy: boolean;
  readonly autoCompress: boolean;
  readonly acousticProfile: AcousticProfileId;
  readonly acousticVolume: number;
  readonly acousticLoop: boolean;
  readonly opticalDensity: OpticalDensityId;
  readonly preferNativeBarcode: boolean;
}

export type ToastTone = "success" | "error" | "info";

export interface Toast {
  readonly id: string;
  readonly message: string;
  readonly tone: ToastTone;
}

export interface CompressResult {
  readonly data: Uint8Array;
  readonly name: string;
  readonly mime: string;
  readonly originalSize: number;
  readonly size: number;
  readonly compressed: boolean;
}

export type {
  AcousticProfileId,
  DecodedFileEntry,
  HardwareDiagnosis,
  OpticalCameraCapabilities,
  OpticalCameraDevice,
  OpticalDensityId,
  OpticalRxEngine,
  PayloadKind,
  PayloadMetadata,
  QuadPosition,
  TextSubkind,
  TransportAdvice,
  TransportKind,
  UltrasonicSpectrumSnapshot,
};
