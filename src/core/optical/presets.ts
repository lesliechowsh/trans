/**
 * Adaptive optical density presets and ETA estimation.
 *
 * Pure TypeScript — zero DOM dependencies.
 */

import type { OpticalDensityId } from "../protocol/types";

export type QrEccLevel = "L" | "M" | "Q" | "H";

export interface OpticalDensityPreset {
  readonly id: OpticalDensityId;
  readonly label: string;
  /** Target RaptorQ symbol size (bytes, multiple of 8 >= 64). */
  readonly mtu: number;
  /** Target transmit frame rate (frames per second). */
  readonly targetFps: number;
  /** QR error correction level (L maximizes density; RaptorQ handles frame loss). */
  readonly ecc: QrEccLevel;
  /** Quiet-zone width in QR modules (ISO 18004 recommends 4). */
  readonly border: number;
  /** Maximum packed payload bytes that qualify for a single static QR frame. */
  readonly singleFrameMaxBytes: number;
}

export const OPTICAL_DENSITIES: Readonly<Record<OpticalDensityId, OpticalDensityPreset>> = {
  robust: {
    id: "robust",
    label: "稳健",
    mtu: 320,
    targetFps: 8,
    ecc: "L",
    border: 4,
    singleFrameMaxBytes: 340,
  },
  balanced: {
    id: "balanced",
    label: "均衡",
    // 640 = 80 * 8 (QR v18 crisp modules) @ 12 fps (~6.5 KB/s net).
    mtu: 640,
    targetFps: 12,
    ecc: "L",
    border: 4,
    singleFrameMaxBytes: 680,
  },
  turbo: {
    id: "turbo",
    label: "极速",
    // 1096 = 137 * 8 (RaptorQ requires an 8-byte aligned MTU >= 64).
    mtu: 1096,
    targetFps: 12,
    ecc: "L",
    border: 4,
    singleFrameMaxBytes: 1140,
  },
};

export const DEFAULT_OPTICAL_DENSITY: OpticalDensityId = "balanced";

export const OPTICAL_DENSITY_LIST: readonly OpticalDensityPreset[] = [
  OPTICAL_DENSITIES.robust,
  OPTICAL_DENSITIES.balanced,
  OPTICAL_DENSITIES.turbo,
];

/** Look up a density preset by id. */
export function getOpticalPreset(id: OpticalDensityId): OpticalDensityPreset {
  return OPTICAL_DENSITIES[id];
}

/**
 * Recommend an optical density tier for a packed payload size:
 *  - <= 1 KiB  -> "robust" (large modules, instant lock on any phone/webcam)
 *  - <= 32 KiB -> "balanced" (640 B @ 12 fps, sweet spot of speed and reliability)
 *  - > 32 KiB  -> "balanced" on narrow phone viewports (< 500 px) to keep QR modules
 *                 comfortably readable; "turbo" (1096 B @ 12 fps) on larger screens.
 */
export function recommendOpticalDensity(
  payloadBytes: number,
  viewportWidthPx?: number,
): OpticalDensityId {
  const safeBytes = Number.isFinite(payloadBytes) && payloadBytes > 0 ? payloadBytes : 0;
  if (safeBytes <= 1_024) return "robust";
  if (safeBytes <= 32_768) return "balanced";
  if (
    viewportWidthPx !== undefined &&
    Number.isFinite(viewportWidthPx) &&
    viewportWidthPx > 0 &&
    viewportWidthPx < 500
  ) {
    return "balanced";
  }
  return "turbo";
}

/**
 * Estimate optical transfer time in seconds (assuming ~85% effective capture
 * efficiency across camera sync, manifest frames, and fountain repair overhead).
 */
export function estimateOpticalEtaSec(
  payloadBytes: number,
  density: OpticalDensityId = DEFAULT_OPTICAL_DENSITY,
): number {
  if (!Number.isFinite(payloadBytes) || payloadBytes <= 0) return 0;
  const preset = OPTICAL_DENSITIES[density];
  if (payloadBytes <= preset.singleFrameMaxBytes) return 0.5;
  const sourceSymbols = Math.ceil(payloadBytes / preset.mtu);
  const effectiveFps = preset.targetFps * 0.85;
  return Math.max(0.5, Number((sourceSymbols / effectiveFps).toFixed(2)));
}
