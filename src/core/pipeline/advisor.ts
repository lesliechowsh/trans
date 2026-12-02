import { OPTICAL_DENSITIES, recommendOpticalDensity } from "../optical/presets";
import type {
  OpticalDensityId,
  PayloadKind,
  TransportAdvice,
} from "../protocol/types";

/**
 * Effective net byte rates (bytes/sec) for the 3 optical QR density presets
 * (`robust`: 320 B @ 8 fps, `balanced`: 640 B @ 12 fps, `turbo`: 1096 B @ 12 fps).
 */
export const OPTICAL_THROUGHPUT_BPS: Readonly<Record<OpticalDensityId, number>> = {
  robust: 2_560,
  balanced: 6_500,
  turbo: 11_200,
};

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

export function estimateOpticalTransportEta(compressedBytes: number, bps: number): number {
  if (compressedBytes === 0) return 0;
  // Allow ~10% framing/manifest overhead with a 0.2s minimum single-frame acquisition floor.
  return Math.max(0.2, roundTenth((compressedBytes * 1.1) / bps));
}

/**
 * Pure optical transport recommendation engine: selects the adaptive QR density,
 * static-vs-fountain framing, and per-preset ETA estimates.
 */
export function adviseTransport(
  compressedBytes: number,
  kind: PayloadKind,
  viewportWidthPx?: number,
): TransportAdvice {
  if (!Number.isFinite(compressedBytes) || compressedBytes < 0) {
    throw new RangeError("compressedBytes must be a finite non-negative number");
  }

  const opticalDensity = recommendOpticalDensity(compressedBytes, viewportWidthPx);
  const preset = OPTICAL_DENSITIES[opticalDensity];
  const opticalFraming =
    compressedBytes <= preset.singleFrameMaxBytes ? "static-qr" : "fountain-qr";

  const opticalEtaSec: Record<OpticalDensityId, number> = {
    robust: estimateOpticalTransportEta(compressedBytes, OPTICAL_THROUGHPUT_BPS.robust),
    balanced: estimateOpticalTransportEta(compressedBytes, OPTICAL_THROUGHPUT_BPS.balanced),
    turbo: estimateOpticalTransportEta(compressedBytes, OPTICAL_THROUGHPUT_BPS.turbo),
  };

  const reason =
    opticalFraming === "static-qr"
      ? `Compact ${kind} payload (${compressedBytes} B) fits in a single static QR frame (${opticalDensity}).`
      : `Payload (${compressedBytes} B) uses adaptive ${opticalDensity} RaptorQ fountain QR frames.`;

  return {
    recommended: "optical",
    reason,
    opticalDensity,
    opticalFraming,
    opticalEtaSec,
  };
}
