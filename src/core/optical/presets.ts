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
    // 400 = 50 * 8 (QR v14 large crisp modules) @ 10 fps (100 ms/frame beats rolling shutter).
    mtu: 400,
    targetFps: 10,
    ecc: "L",
    border: 4,
    singleFrameMaxBytes: 420,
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
 *  - <= 64 KiB -> "balanced" (sweet spot of throughput and reliability)
 *  - > 64 KiB  -> "turbo" (minimizes total frame count for large files)
 */
export function recommendOpticalDensity(payloadBytes: number): OpticalDensityId {
  const safeBytes = Number.isFinite(payloadBytes) && payloadBytes > 0 ? payloadBytes : 0;
  if (safeBytes <= 1_024) return "robust";
  if (safeBytes <= 65_536) return "balanced";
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
