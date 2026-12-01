/**
 * Shared app-level types. This module stays free of runtime imports from
 * `src/core/**` so UI components can be tested cleanly with mocked engines.
 */

import type {
  DecodedFileEntry,
  DecodedPayload,
  PayloadKind,
  PayloadMetadata,
  TextSubkind,
  TransportAdvice,
  TransportKind,
} from "../core/protocol/types";
import type {
  OpticalCameraCapabilities,
  OpticalCameraDevice,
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

export type AcousticTxPhase = "sending" | "waiting-ack";

export interface AcousticTxProgress {
  readonly frameIndex: number;
  readonly frameCount: number;
  readonly cycle: number;
  readonly totalCycles: number | null;
  readonly elapsedSec: number;
  readonly estimatedSec: number;
  readonly singleFrame: boolean;
  readonly phase?: AcousticTxPhase;
  readonly roundElapsedSec: number;
  readonly roundDurationSec: number;
}

export interface OpticalTxProgress {
  readonly frameIndex: number;
  readonly frameCount: number;
  readonly cycle: number;
  readonly staticMode: boolean;
}

export interface AcousticRxProgress {
  readonly msgId: number;
  readonly received: number;
  readonly required: number;
}

export interface OpticalRxProgress {
  readonly msgId: number;
  readonly received: number;
  readonly required: number;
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
  pause(): void;
  resume(): void;
  stop(): void;
  readonly paused: boolean;
}

export interface AcousticReceiveController {
  stop(): Promise<void>;
}

export interface OpticalReceiveController {
  stop(): Promise<void>;
  readonly capabilities: OpticalCameraCapabilities;
  readonly activeDeviceId: string | null;
  listCameras(): Promise<OpticalCameraDevice[]>;
  switchCamera(deviceId: string): Promise<OpticalCameraCapabilities>;
  setTorch(enabled: boolean): Promise<boolean>;
}

export interface AcousticReceiveHandlers {
  onLevel?(level: number): void;
  onStats?(stats: ReceiveStats): void;
  onProgress?(progress: AcousticRxProgress): void;
  onEnvelope?(envelopeBytes: Uint8Array, msgId: number, ackTag?: number): void;
  onPayload?(payload: DecodedPayload, msgId: number, ackTag?: number): void;
  onHardwareHint?(hint: string | null): void;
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
  DecodedFileEntry,
  DecodedPayload,
  OpticalCameraCapabilities,
  OpticalCameraDevice,
  PayloadKind,
  PayloadMetadata,
  QuadPosition,
  TextSubkind,
  TransportAdvice,
  TransportKind,
};
