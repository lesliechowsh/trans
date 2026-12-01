import type {
  AcousticProfileId,
  OpticalDensityId,
  PayloadKind,
  TransportAdvice,
  TransportKind,
} from "../protocol/types";

/** Sweet spot where hands-free silent ultrasound is recommended by default. */
export const ACOUSTIC_SWEET_SPOT_BYTES = 150;

/** Above this threshold optical QR is strongly preferred, though ultrasound remains allowed. */
export const ACOUSTIC_SOFT_CAP_BYTES = 1024;

/** Hard maximum compressed payload size allowed over silent ultrasound (4 KiB). */
export const ACOUSTIC_HARD_CAP_BYTES = 4096;

/**
 * Effective net byte rates (bytes/sec) measured for the 4 silent ggwave profiles
 * (see Stage 1 acoustic research benchmarks).
 */
export const ACOUSTIC_THROUGHPUT_BPS: Readonly<Record<AcousticProfileId, number>> = {
  "ultra-silent": 5.68,
  "high-silent": 5.68,
  "fast-silent": 11.36,
  "robust-silent": 2.84,
};

/**
 * Effective net byte rates (bytes/sec) for the 3 optical QR density presets
 * (`robust`: 320 B @ 8 fps, `balanced`: 640 B @ 10 fps, `turbo`: 1096 B @ 12 fps).
 */
export const OPTICAL_THROUGHPUT_BPS: Readonly<Record<OpticalDensityId, number>> = {
  robust: 2_560,
  balanced: 6_400,
  turbo: 13_152,
};

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function estimateAcousticEta(compressedBytes: number, bps: number): number {
  if (compressedBytes === 0) return 0;
  // Single fixed frame carries a small minimum slot; multi-frame fountain adds ~25% framing overhead.
  const effectiveBytes =
    compressedBytes <= 64 ? Math.max(16, compressedBytes) : compressedBytes * 1.25;
  return roundTenth(effectiveBytes / bps);
}

function estimateOpticalEta(compressedBytes: number, bps: number): number {
  if (compressedBytes === 0) return 0;
  // Allow ~10% framing/manifest overhead with a 0.2s minimum single-frame acquisition floor.
  return Math.max(0.2, roundTenth((compressedBytes * 1.1) / bps));
}

/**
 * Pure transport recommendation engine: compares silent ultrasound vs optical QR
 * given the final wire byte size and payload kind.
 */
export function adviseTransport(compressedBytes: number, kind: PayloadKind): TransportAdvice {
  if (!Number.isFinite(compressedBytes) || compressedBytes < 0) {
    throw new RangeError("compressedBytes must be a finite non-negative number");
  }

  const acousticEtaSec: Record<AcousticProfileId, number> = {
    "ultra-silent": estimateAcousticEta(compressedBytes, ACOUSTIC_THROUGHPUT_BPS["ultra-silent"]),
    "high-silent": estimateAcousticEta(compressedBytes, ACOUSTIC_THROUGHPUT_BPS["high-silent"]),
    "fast-silent": estimateAcousticEta(compressedBytes, ACOUSTIC_THROUGHPUT_BPS["fast-silent"]),
    "robust-silent": estimateAcousticEta(compressedBytes, ACOUSTIC_THROUGHPUT_BPS["robust-silent"]),
  };

  const opticalEtaSec: Record<OpticalDensityId, number> = {
    robust: estimateOpticalEta(compressedBytes, OPTICAL_THROUGHPUT_BPS.robust),
    balanced: estimateOpticalEta(compressedBytes, OPTICAL_THROUGHPUT_BPS.balanced),
    turbo: estimateOpticalEta(compressedBytes, OPTICAL_THROUGHPUT_BPS.turbo),
  };

  const acousticAllowed = compressedBytes <= ACOUSTIC_HARD_CAP_BYTES;

  let recommended: TransportKind;
  let reason: string;

  if (compressedBytes <= ACOUSTIC_SWEET_SPOT_BYTES) {
    recommended = "acoustic";
    reason = `Compact ${kind} payload (${compressedBytes} B) fits in the silent ultrasound sweet spot for hands-free transfer.`;
  } else if (compressedBytes <= ACOUSTIC_SOFT_CAP_BYTES) {
    recommended = "optical";
    reason = `Medium ${kind} payload (${compressedBytes} B) transfers much faster over optical QR; silent ultrasound is still available.`;
  } else if (acousticAllowed) {
    recommended = "optical";
    reason = `Large ${kind} payload (${compressedBytes} B) is much faster over optical QR; silent ultrasound is still allowed up to ${ACOUSTIC_HARD_CAP_BYTES} B.`;
  } else {
    recommended = "optical";
    reason = `Payload (${compressedBytes} B) exceeds the ${ACOUSTIC_HARD_CAP_BYTES} B silent ultrasound cap; use optical QR.`;
  }

  return {
    recommended,
    reason,
    acousticEtaSec,
    opticalEtaSec,
    acousticAllowed,
    acousticHardCapBytes: ACOUSTIC_HARD_CAP_BYTES,
  };
}
