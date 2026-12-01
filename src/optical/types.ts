/**
 * Shared runtime & worker types for the browser optical transport layer.
 */

import type { OpticalDensityId } from "../core/protocol/types";

export interface QuadPoint {
  readonly x: number;
  readonly y: number;
}

export interface QuadPosition {
  readonly topLeft: QuadPoint;
  readonly topRight: QuadPoint;
  readonly bottomLeft: QuadPoint;
  readonly bottomRight: QuadPoint;
}

export type OpticalRxEngine = "native" | "zxing-wasm";

export type OpticalRxWorkerRequest =
  | { readonly type: "warmup" }
  | {
      readonly type: "decode";
      readonly id: number;
      readonly buffer: ArrayBuffer;
      readonly width: number;
      readonly height: number;
      readonly tryHarder?: boolean;
    };

export type OpticalRxWorkerResponse =
  | { readonly type: "ready" }
  | {
      readonly type: "result";
      readonly id: number;
      readonly text: string | null;
      readonly position: QuadPosition | null;
      readonly decodeMs: number;
    }
  | {
      readonly type: "error";
      readonly id?: number;
      readonly message: string;
    };

export interface OpticalScanEvent {
  readonly text: string;
  /** Corner coordinates in the source `<video>` intrinsic pixel space. */
  readonly position: QuadPosition | null;
  readonly decodeMs: number;
  readonly fps: number;
  readonly engine: OpticalRxEngine;
}

export interface OpticalScanTelemetry {
  readonly framesProcessed: number;
  readonly framesDecoded: number;
  readonly decodeMs: number;
  readonly fps: number;
  readonly engine: OpticalRxEngine;
  /** Latest detected quad in `<video>` intrinsic pixel space, or `null` on miss. */
  readonly position: QuadPosition | null;
}

export interface OpticalTxFrameEvent {
  readonly frameIndex: number;
  readonly frameCount: number;
  readonly cycle: number;
  readonly fps: number;
  readonly actualFps: number;
  readonly staticMode: boolean;
  readonly density: OpticalDensityId;
  readonly qrVersion: number;
}

export interface OpticalCameraDevice {
  readonly deviceId: string;
  readonly label: string;
  readonly facing: "environment" | "user" | "unknown";
}

export interface OpticalCameraCapabilities {
  readonly torch: boolean;
  readonly zoom: {
    readonly min: number;
    readonly max: number;
    readonly step: number;
  } | null;
  readonly continuousFocus: boolean;
}
