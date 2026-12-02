/**
 * Pluggable, priority-ordered rule contracts and built-in rules for the
 * SonicDrop unified transfer decision engine.
 *
 * Pure TypeScript — zero DOM, zero WASM runtime dependencies.
 * Reuses single-source constants from `src/core/optical/presets.ts` and
 * `src/core/pipeline/advisor.ts`.
 */

import { OPTICAL_DENSITIES, recommendOpticalDensity } from "../optical/presets";
import { ACOUSTIC_THROUGHPUT_BPS, OPTICAL_THROUGHPUT_BPS } from "../pipeline/advisor";
import type {
  AcousticProfileId,
  CompressionCodec,
  OpticalDensityId,
  PayloadKind,
  TransportKind,
} from "../protocol/types";
import type { FormatDescriptor } from "./formats";

export interface DecisionThresholds {
  readonly acousticSweetSpotBytes: number;
  readonly acousticSoftCapBytes: number;
  readonly acousticHardCapBytes: number;
  readonly compactTextMaxBytes: number;
  readonly brotliShortThresholdBytes: number;
  readonly losslessMinGainRatio: number;
  readonly maxMessageBytes: number;
  readonly maxImageSourceBytes: number;
  readonly maxBundleRawBytes: number;
  readonly envelopeOverheadPlainBytes: number;
  readonly envelopeOverheadEncryptedBytes: number;
}

export const DEFAULT_DECISION_THRESHOLDS: DecisionThresholds = Object.freeze({
  acousticSweetSpotBytes: 120,
  acousticSoftCapBytes: 256,
  acousticHardCapBytes: 512,
  compactTextMaxBytes: 57,
  brotliShortThresholdBytes: 1024,
  losslessMinGainRatio: 0.95,
  maxMessageBytes: 4 * 1024 * 1024,
  maxImageSourceBytes: 25 * 1024 * 1024,
  maxBundleRawBytes: 8 * 1024 * 1024,
  envelopeOverheadPlainBytes: 96,
  envelopeOverheadEncryptedBytes: 128,
});

export interface DecisionInput {
  readonly kind: PayloadKind;
  readonly rawBytes: number;
  /** Optional packed SD3 wire envelope bytes (for post-pack exact decisions). */
  readonly wireBytes?: number;
  /** Optional raw bytes or prefix slice for magic-byte format detection. */
  readonly bytes?: Uint8Array;
  readonly name?: string;
  readonly mime?: string;
  readonly encrypted?: boolean;
  readonly compress?: boolean;
  readonly preferredChannel?: "auto" | TransportKind;
  readonly viewportWidthPx?: number;
  /** Global setting: opt-in automatic lossy image compression (MUST default false). */
  readonly autoCompressLossy?: boolean;
  /** Explicit per-image user toggle on the composer card. */
  readonly userImageMode?: "original" | "fast";
  /** Explicit user confirmation when a >4 MB raster image requires lossy conversion. */
  readonly lossyConfirmed?: boolean;
}

export interface DecisionContext {
  readonly input: DecisionInput;
  readonly format: FormatDescriptor;
  readonly thresholds: DecisionThresholds;
  readonly rawBytes: number;
  readonly encrypted: boolean;
  readonly compress: boolean;
  readonly preferredChannel: "auto" | TransportKind;
}

/* ------------------------------------------------------------------ *
 * Rule Plan Contracts
 * ------------------------------------------------------------------ */

export interface CompressionPlan {
  readonly codec: CompressionCodec;
  readonly fallbackCodec?: CompressionCodec;
  readonly quality?: number;
  readonly effort?: number;
  readonly minGainRatio: number;
  readonly ruleId: string;
  readonly reason: string;
}

export type LossyPolicyStatus =
  | "lossless"
  | "lossy-enabled"
  | "lossy-confirm-required"
  | "rejected";

export interface LossyPolicyPlan {
  readonly status: LossyPolicyStatus;
  readonly allowSend: boolean;
  readonly defaultMode: "original" | "fast";
  readonly originalAllowed: boolean;
  readonly requiresExplicitConfirm: boolean;
  readonly ruleId: string;
  readonly reason: string;
}

export interface TransportPlan {
  readonly selected: TransportKind;
  readonly recommended: TransportKind;
  readonly acousticAllowed: boolean;
  readonly acousticHardCapBytes: number;
  readonly acousticFraming?: "compact-text" | "chunk-xor";
  readonly opticalDensity: OpticalDensityId;
  readonly opticalFraming: "static-qr" | "fountain-qr";
  readonly acousticEtaSec: Readonly<Record<AcousticProfileId, number>>;
  readonly opticalEtaSec: Readonly<Record<OpticalDensityId, number>>;
  readonly ruleId: string;
  readonly reason: string;
}

export interface DecisionRule<TPlan> {
  readonly id: string;
  readonly priority: number;
  evaluate(ctx: DecisionContext): TPlan | null;
}

export type CompressionRule = DecisionRule<CompressionPlan>;
export type LossyPolicyRule = DecisionRule<LossyPolicyPlan>;
export type TransportRule = DecisionRule<TransportPlan>;

/* ------------------------------------------------------------------ *
 * Built-In Compression Rules
 * ------------------------------------------------------------------ */

export const BUILTIN_COMPRESSION_RULES: readonly CompressionRule[] = [
  {
    id: "compression-disabled-or-empty",
    priority: 1000,
    evaluate(ctx) {
      if (!ctx.compress || ctx.rawBytes === 0) {
        return {
          codec: "none",
          minGainRatio: ctx.thresholds.losslessMinGainRatio,
          ruleId: "compression-disabled-or-empty",
          reason: ctx.rawBytes === 0 ? "Empty payload skips compression." : "Compression disabled by caller.",
        };
      }
      return null;
    },
  },
  {
    id: "jxl-jpeg-lossless",
    priority: 800,
    evaluate(ctx) {
      if (!ctx.format.isLosslessJpegCandidate) return null;
      return {
        codec: "jxl-jpeg",
        fallbackCodec: "none",
        effort: 3,
        minGainRatio: ctx.thresholds.losslessMinGainRatio,
        ruleId: "jxl-jpeg-lossless",
        reason: "JPEG payload qualifies for 100% bit-exact lossless JXL-JPEG recompression (effort 3).",
      };
    },
  },
  {
    id: "skip-incompressible",
    priority: 700,
    evaluate(ctx) {
      if (ctx.format.compressible) return null;
      return {
        codec: "none",
        minGainRatio: ctx.thresholds.losslessMinGainRatio,
        ruleId: "skip-incompressible",
        reason: `Format "${ctx.format.category}" is already compressed; skipping generic lossless pass.`,
      };
    },
  },
  {
    id: "brotli-short",
    priority: 500,
    evaluate(ctx) {
      if (ctx.rawBytes > ctx.thresholds.brotliShortThresholdBytes) return null;
      return {
        codec: "brotli",
        fallbackCodec: "deflate",
        quality: 6,
        minGainRatio: ctx.thresholds.losslessMinGainRatio,
        ruleId: "brotli-short",
        reason: "Short compressible payload uses Brotli Q6 (static dictionary shrinks short snippets).",
      };
    },
  },
  {
    id: "brotli-large",
    priority: 400,
    evaluate(ctx) {
      return {
        codec: "brotli",
        fallbackCodec: "deflate",
        quality: 9,
        minGainRatio: ctx.thresholds.losslessMinGainRatio,
        ruleId: "brotli-large",
        reason: "Compressible payload uses Brotli Q9 with fflate deflate fallback.",
      };
    },
  },
];

/* ------------------------------------------------------------------ *
 * Built-In Lossy Policy Rules (Lossless-by-Default Invariant)
 * ------------------------------------------------------------------ */

export const BUILTIN_LOSSY_RULES: readonly LossyPolicyRule[] = [
  {
    id: "reject-oversized-raster-image",
    priority: 1000,
    evaluate(ctx) {
      if (!ctx.format.isRasterImage || ctx.rawBytes <= ctx.thresholds.maxImageSourceBytes) {
        return null;
      }
      return {
        status: "rejected",
        allowSend: false,
        defaultMode: "original",
        originalAllowed: false,
        requiresExplicitConfirm: false,
        ruleId: "reject-oversized-raster-image",
        reason: `Raster image (${ctx.rawBytes} B) exceeds maximum source limit (${ctx.thresholds.maxImageSourceBytes} B).`,
      };
    },
  },
  {
    id: "reject-oversized-bundle",
    priority: 950,
    evaluate(ctx) {
      if (ctx.input.kind !== "bundle" || ctx.rawBytes <= ctx.thresholds.maxBundleRawBytes) {
        return null;
      }
      return {
        status: "rejected",
        allowSend: false,
        defaultMode: "original",
        originalAllowed: false,
        requiresExplicitConfirm: false,
        ruleId: "reject-oversized-bundle",
        reason: `Multi-file bundle (${ctx.rawBytes} B) exceeds raw bundle limit (${ctx.thresholds.maxBundleRawBytes} B).`,
      };
    },
  },
  {
    id: "reject-oversized-non-raster",
    priority: 900,
    evaluate(ctx) {
      if (
        ctx.format.isRasterImage ||
        ctx.input.kind === "bundle" ||
        ctx.rawBytes <= ctx.thresholds.maxMessageBytes
      ) {
        return null;
      }
      return {
        status: "rejected",
        allowSend: false,
        defaultMode: "original",
        originalAllowed: false,
        requiresExplicitConfirm: false,
        ruleId: "reject-oversized-non-raster",
        reason: `Payload (${ctx.rawBytes} B) exceeds single-transfer message cap (${ctx.thresholds.maxMessageBytes} B).`,
      };
    },
  },
  {
    id: "raster-over-message-cap",
    priority: 800,
    evaluate(ctx) {
      if (!ctx.format.isRasterImage || ctx.rawBytes <= ctx.thresholds.maxMessageBytes) {
        return null;
      }
      if (ctx.input.autoCompressLossy || ctx.input.lossyConfirmed) {
        return {
          status: "lossy-enabled",
          allowSend: true,
          defaultMode: "fast",
          originalAllowed: false,
          requiresExplicitConfirm: false,
          ruleId: "raster-over-message-cap",
          reason: "Oversized raster image approved for lossy fast compression.",
        };
      }
      return {
        status: "lossy-confirm-required",
        allowSend: false,
        defaultMode: "fast",
        originalAllowed: false,
        requiresExplicitConfirm: true,
        ruleId: "raster-over-message-cap",
        reason: "Raster image exceeds 4 MB lossless cap; explicit user confirmation is required before lossy conversion.",
      };
    },
  },
  {
    id: "raster-within-message-cap",
    priority: 600,
    evaluate(ctx) {
      if (!ctx.format.isRasterImage) return null;
      const useFast =
        ctx.input.userImageMode === "fast" ||
        (ctx.input.userImageMode === undefined && Boolean(ctx.input.autoCompressLossy));
      if (useFast) {
        return {
          status: "lossy-enabled",
          allowSend: true,
          defaultMode: "fast",
          originalAllowed: true,
          requiresExplicitConfirm: false,
          ruleId: "raster-within-message-cap",
          reason: "User explicitly opted into lossy fast image compression.",
        };
      }
      return {
        status: "lossless",
        allowSend: true,
        defaultMode: "original",
        originalAllowed: true,
        requiresExplicitConfirm: false,
        ruleId: "raster-within-message-cap",
        reason: "Raster image defaults strictly to 100% lossless original bytes.",
      };
    },
  },
  {
    id: "default-lossless",
    priority: 100,
    evaluate() {
      return {
        status: "lossless",
        allowSend: true,
        defaultMode: "original",
        originalAllowed: true,
        requiresExplicitConfirm: false,
        ruleId: "default-lossless",
        reason: "Payload transfers 100% bit-exact lossless.",
      };
    },
  },
];

/* ------------------------------------------------------------------ *
 * Built-In Transport Rules (Single Source for Pre-Pack & Post-Pack)
 * ------------------------------------------------------------------ */

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function estimateAcousticEta(bytes: number, bps: number): number {
  if (bytes <= 0) return 0;
  const effectiveBytes = bytes <= 64 ? Math.max(16, bytes) : bytes * 1.25;
  return roundTenth(effectiveBytes / bps);
}

function estimateOpticalEta(bytes: number, bps: number): number {
  if (bytes <= 0) return 0;
  return Math.max(0.2, roundTenth((bytes * 1.1) / bps));
}

export const BUILTIN_TRANSPORT_RULES: readonly TransportRule[] = [
  {
    id: "default-airgap-transport",
    priority: 500,
    evaluate(ctx) {
      const { thresholds, rawBytes, encrypted, preferredChannel } = ctx;
      const isPlainUnencryptedText = ctx.input.kind === "text" && !encrypted;
      const hasWire =
        ctx.input.wireBytes !== undefined &&
        Number.isFinite(ctx.input.wireBytes) &&
        ctx.input.wireBytes >= 0;

      const overhead = encrypted
        ? thresholds.envelopeOverheadEncryptedBytes
        : thresholds.envelopeOverheadPlainBytes;

      const effectiveBytes = hasWire
        ? ctx.input.wireBytes!
        : isPlainUnencryptedText
          ? rawBytes
          : rawBytes + overhead;

      const acousticAllowed = hasWire
        ? ctx.input.wireBytes! <= thresholds.acousticHardCapBytes ||
          (isPlainUnencryptedText && rawBytes <= thresholds.acousticHardCapBytes)
        : isPlainUnencryptedText
          ? rawBytes <= thresholds.acousticHardCapBytes
          : rawBytes + overhead <= thresholds.acousticHardCapBytes;

      const recommended: TransportKind =
        isPlainUnencryptedText && rawBytes <= thresholds.acousticSweetSpotBytes
          ? "acoustic"
          : "optical";

      const selected: TransportKind = !acousticAllowed
        ? "optical"
        : preferredChannel === "acoustic"
          ? "acoustic"
          : preferredChannel === "optical"
            ? "optical"
            : recommended;

      const acousticFraming: "compact-text" | "chunk-xor" | undefined = acousticAllowed
        ? isPlainUnencryptedText && !ctx.input.name && rawBytes <= thresholds.compactTextMaxBytes
          ? "compact-text"
          : "chunk-xor"
        : undefined;

      const opticalDensity = recommendOpticalDensity(effectiveBytes, ctx.input.viewportWidthPx);
      const preset = OPTICAL_DENSITIES[opticalDensity];
      const opticalFraming: "static-qr" | "fountain-qr" =
        effectiveBytes <= preset.singleFrameMaxBytes ? "static-qr" : "fountain-qr";

      const acousticEtaSec: Record<AcousticProfileId, number> = {
        "ultra-silent": estimateAcousticEta(effectiveBytes, ACOUSTIC_THROUGHPUT_BPS["ultra-silent"]),
        "high-silent": estimateAcousticEta(effectiveBytes, ACOUSTIC_THROUGHPUT_BPS["high-silent"]),
        "fast-silent": estimateAcousticEta(effectiveBytes, ACOUSTIC_THROUGHPUT_BPS["fast-silent"]),
        "robust-silent": estimateAcousticEta(effectiveBytes, ACOUSTIC_THROUGHPUT_BPS["robust-silent"]),
      };

      const opticalEtaSec: Record<OpticalDensityId, number> = {
        robust: estimateOpticalEta(effectiveBytes, OPTICAL_THROUGHPUT_BPS.robust),
        balanced: estimateOpticalEta(effectiveBytes, OPTICAL_THROUGHPUT_BPS.balanced),
        turbo: estimateOpticalEta(effectiveBytes, OPTICAL_THROUGHPUT_BPS.turbo),
      };

      const reason = !acousticAllowed
        ? `Payload (${effectiveBytes} B) exceeds ${thresholds.acousticHardCapBytes} B acoustic cap; using optical ${opticalDensity} (${opticalFraming}).`
        : selected === "acoustic"
          ? `Compact payload (${effectiveBytes} B) uses hands-free silent ultrasound (${acousticFraming}).`
          : `Payload (${effectiveBytes} B) uses optical ${opticalDensity} (${opticalFraming}).`;

      return {
        selected,
        recommended,
        acousticAllowed,
        acousticHardCapBytes: thresholds.acousticHardCapBytes,
        ...(acousticFraming !== undefined ? { acousticFraming } : {}),
        opticalDensity,
        opticalFraming,
        acousticEtaSec,
        opticalEtaSec,
        ruleId: "default-airgap-transport",
        reason,
      };
    },
  },
];
