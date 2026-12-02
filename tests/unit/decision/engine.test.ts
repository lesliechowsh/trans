import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DECISION_THRESHOLDS,
  createDecisionEngine,
  decideTransfer,
  defaultDecisionEngine,
  type DecisionInput,
} from "../../../src/core/decision";
import { packPayload, unpackPayload } from "../../../src/core/pipeline";
import type { PayloadKind } from "../../../src/core/protocol/types";

describe("decision/engine (compression, lossy policy, optical transport & extensibility)", () => {
  it("selects optimal lossless compression plans across formats and sizes", () => {
    expect(
      defaultDecisionEngine.decideCompression({
        kind: "text",
        rawBytes: 0,
      }),
    ).toMatchObject({ codec: "none", ruleId: "compression-disabled-or-empty" });

    expect(
      defaultDecisionEngine.decideCompression({
        kind: "text",
        rawBytes: 4096,
        compress: false,
      }),
    ).toMatchObject({ codec: "none", ruleId: "compression-disabled-or-empty" });

    expect(
      defaultDecisionEngine.decideCompression({
        kind: "image",
        rawBytes: 500_000,
        mime: "image/jpeg",
        name: "photo.jpg",
      }),
    ).toMatchObject({
      codec: "jxl-jpeg",
      fallbackCodec: "none",
      effort: 3,
      ruleId: "jxl-jpeg-lossless",
    });

    for (const sample of [
      { kind: "image" as const, mime: "image/png", name: "ui.png" },
      { kind: "file" as const, mime: "application/pdf", name: "doc.pdf" },
      { kind: "image" as const, mime: "", name: "IMG_1.HEIC" },
      { kind: "file" as const, mime: "", name: "slides.pptx" },
      { kind: "file" as const, mime: "video/mp4", name: "clip.mp4" },
    ]) {
      expect(
        defaultDecisionEngine.decideCompression({ ...sample, rawBytes: 200_000 }),
        sample.name,
      ).toMatchObject({ codec: "none", ruleId: "skip-incompressible" });
    }

    expect(
      defaultDecisionEngine.decideCompression({
        kind: "text",
        rawBytes: 220,
      }),
    ).toMatchObject({
      codec: "brotli",
      fallbackCodec: "deflate",
      quality: 6,
      ruleId: "brotli-short",
    });

    expect(
      defaultDecisionEngine.decideCompression({
        kind: "file",
        rawBytes: 50_000,
        name: "diagram.svg",
        mime: "image/svg+xml",
      }),
    ).toMatchObject({
      codec: "brotli",
      fallbackCodec: "deflate",
      quality: 9,
      ruleId: "brotli-large",
    });
  });

  it("enforces lossless-by-default & explicit lossy confirmation invariants", () => {
    const MB = 1024 * 1024;

    const smallPhoto = decideTransfer({
      kind: "image",
      rawBytes: 2 * MB,
      mime: "image/jpeg",
      name: "photo.jpg",
    });
    expect(smallPhoto.lossy).toMatchObject({
      status: "lossless",
      allowSend: true,
      defaultMode: "original",
      originalAllowed: true,
      requiresExplicitConfirm: false,
    });

    const optInFast = defaultDecisionEngine.decideLossyPolicy({
      kind: "image",
      rawBytes: 2 * MB,
      mime: "image/png",
      userImageMode: "fast",
    });
    expect(optInFast).toMatchObject({
      status: "lossy-enabled",
      allowSend: true,
      defaultMode: "fast",
      originalAllowed: true,
      requiresExplicitConfirm: false,
    });

    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "image",
        rawBytes: 2 * MB,
        mime: "image/png",
        autoCompressLossy: true,
      }).status,
    ).toBe("lossy-enabled");
    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "image",
        rawBytes: 2 * MB,
        mime: "image/png",
        autoCompressLossy: true,
        userImageMode: "original",
      }).status,
    ).toBe("lossless");

    const largeUnconfirmed = decideTransfer({
      kind: "image",
      rawBytes: 6 * MB,
      mime: "image/jpeg",
      name: "IMG_big.jpg",
    });
    expect(largeUnconfirmed.lossy).toMatchObject({
      status: "lossy-confirm-required",
      allowSend: false,
      defaultMode: "fast",
      originalAllowed: false,
      requiresExplicitConfirm: true,
    });

    const largeConfirmed = defaultDecisionEngine.decideLossyPolicy({
      kind: "image",
      rawBytes: 6 * MB,
      mime: "image/jpeg",
      lossyConfirmed: true,
    });
    expect(largeConfirmed).toMatchObject({
      status: "lossy-enabled",
      allowSend: true,
      defaultMode: "fast",
      originalAllowed: false,
      requiresExplicitConfirm: false,
    });

    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "image",
        rawBytes: 6 * MB,
        mime: "image/jpeg",
        autoCompressLossy: true,
      }),
    ).toMatchObject({ status: "lossy-enabled", allowSend: true, originalAllowed: false });

    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "image",
        rawBytes: 26 * MB,
        mime: "image/jpeg",
      }),
    ).toMatchObject({
      status: "rejected",
      allowSend: false,
      ruleId: "reject-oversized-raster-image",
    });

    expect(
      decideTransfer({
        kind: "image",
        rawBytes: 500_000,
        mime: "image/svg+xml",
        name: "chart.svg",
        autoCompressLossy: true,
      }).lossy,
    ).toMatchObject({ status: "lossless", allowSend: true, ruleId: "default-lossless" });

    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "image",
        rawBytes: 5 * MB,
        mime: "image/svg+xml",
        name: "huge.svg",
      }),
    ).toMatchObject({ status: "rejected", allowSend: false, ruleId: "reject-oversized-non-raster" });

    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "file",
        rawBytes: 5 * MB,
        name: "book.pdf",
        mime: "application/pdf",
      }),
    ).toMatchObject({ status: "rejected", allowSend: false, ruleId: "reject-oversized-non-raster" });

    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "bundle",
        rawBytes: 9 * MB,
      }),
    ).toMatchObject({ status: "rejected", allowSend: false, ruleId: "reject-oversized-bundle" });
  });

  it("plans static vs fountain QR framing, pre/post-pack estimates, and viewport density", () => {
    const shortUrl = decideTransfer({
      kind: "text",
      rawBytes: 60,
    });
    expect(shortUrl.transport).toMatchObject({
      recommended: "optical",
      selected: "optical",
      opticalDensity: "robust",
      opticalFraming: "static-qr",
    });
    expect(shortUrl.trace).toEqual({
      formatDetectedBy: "kind",
      compressionRuleId: "brotli-short",
      lossyRuleId: "default-lossless",
      transportRuleId: "default-optical-transport",
    });

    // Encrypted short payload (128 B crypto+envelope overhead) stays static-qr in robust tier (<= 340 B)
    const encryptedShort = defaultDecisionEngine.decideTransport({
      kind: "text",
      rawBytes: 100,
      encrypted: true,
    });
    expect(encryptedShort.opticalDensity).toBe("robust");
    expect(encryptedShort.opticalFraming).toBe("static-qr");

    // Preferred optical density override
    const pinnedTurbo = defaultDecisionEngine.decideTransport({
      kind: "file",
      rawBytes: 900,
      wireBytes: 900,
      preferredDensity: "turbo",
    });
    expect(pinnedTurbo.opticalDensity).toBe("turbo");
    expect(pinnedTurbo.opticalFraming).toBe("static-qr");

    // Narrow mobile (< 500px) uses balanced vs wide desktop (>= 500px) uses turbo for large files
    const phoneLarge = defaultDecisionEngine.decideTransport({
      kind: "image",
      rawBytes: 100_000,
      wireBytes: 100_000,
      viewportWidthPx: 390,
    });
    expect(phoneLarge.opticalDensity).toBe("balanced");
    expect(phoneLarge.opticalFraming).toBe("fountain-qr");

    const desktopLarge = defaultDecisionEngine.decideTransport({
      kind: "image",
      rawBytes: 100_000,
      wireBytes: 100_000,
      viewportWidthPx: 1280,
    });
    expect(desktopLarge.opticalDensity).toBe("turbo");
    expect(desktopLarge.opticalFraming).toBe("fountain-qr");

    // NaN / negative rawBytes normalize safely
    const zeroSafe = defaultDecisionEngine.decideTransport({
      kind: "text",
      rawBytes: Number.NaN,
      wireBytes: 0,
    });
    expect(zeroSafe.opticalEtaSec.balanced).toBe(0);
  });

  it("supports immutable .extend() custom rules (higher priority & same-priority override) and governs packPayload", async () => {
    const custom = defaultDecisionEngine.extend({
      thresholds: { brotliShortThresholdBytes: 512 },
      compressionRules: [
        {
          id: "custom-force-deflate-for-json",
          priority: 900,
          evaluate(ctx) {
            if (ctx.format.category !== "code") return null;
            return {
              codec: "deflate",
              minGainRatio: ctx.thresholds.losslessMinGainRatio,
              ruleId: "custom-force-deflate-for-json",
              reason: "Custom rule forces deflate for code/JSON.",
            };
          },
        },
      ],
      lossyRules: [
        {
          id: "custom-override-same-priority",
          priority: 100,
          evaluate() {
            return {
              status: "lossless",
              allowSend: true,
              defaultMode: "original",
              originalAllowed: true,
              requiresExplicitConfirm: false,
              ruleId: "custom-override-same-priority",
              reason: "Custom rule overrode same-priority default.",
            };
          },
        },
      ],
      transportRules: [
        {
          id: "custom-robust-density",
          priority: 600,
          evaluate(ctx) {
            const base = defaultDecisionEngine.decideTransport(ctx.input);
            return {
              ...base,
              opticalDensity: "robust",
              ruleId: "custom-robust-density",
              reason: "Custom policy pins robust QR density.",
            };
          },
        },
      ],
    });

    expect(defaultDecisionEngine.thresholds.brotliShortThresholdBytes).toBe(
      DEFAULT_DECISION_THRESHOLDS.brotliShortThresholdBytes,
    );

    expect(custom.thresholds.brotliShortThresholdBytes).toBe(512);
    const customDecision = custom.decide({
      kind: "file",
      rawBytes: 4096,
      name: "config.json",
      mime: "application/json",
    });
    expect(customDecision.trace.compressionRuleId).toBe("custom-force-deflate-for-json");
    expect(customDecision.trace.lossyRuleId).toBe("custom-override-same-priority");
    expect(customDecision.trace.transportRuleId).toBe("custom-robust-density");
    expect(customDecision.transport.opticalDensity).toBe("robust");

    const jsonBytes = new TextEncoder().encode('{"hello":"trans","ok":true}\n'.repeat(40));
    const packedWithCustom = await packPayload(
      { kind: "file", data: jsonBytes, name: "config.json", mime: "application/json" },
      { decisionEngine: custom },
    );
    expect(packedWithCustom.metadata.compression).toBe("deflate");
    expect((await unpackPayload(packedWithCustom.bytes)).data).toEqual(jsonBytes);

    const emptyEngine = createDecisionEngine({ compressionRules: [] });
    expect(() => emptyEngine.decideCompression({ kind: "text", rawBytes: 10 })).toThrow(
      /No compression decision rule matched/,
    );
  });

  it("property: lossy safety & optical transport invariants hold across arbitrary inputs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<PayloadKind>("text", "image", "file", "bundle"),
        fc.integer({ min: 0, max: 30 * 1024 * 1024 }),
        fc.constantFrom(
          "text/plain",
          "image/jpeg",
          "image/png",
          "image/svg+xml",
          "application/pdf",
          "application/json",
          "",
        ),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.option(fc.integer({ min: 320, max: 1920 }), { nil: undefined }),
        (kind, rawBytes, mime, encrypted, autoCompressLossy, lossyConfirmed, viewportWidthPx) => {
          const input: DecisionInput = {
            kind,
            rawBytes,
            mime,
            encrypted,
            autoCompressLossy,
            lossyConfirmed,
            viewportWidthPx,
          };
          const decision = decideTransfer(input);

          if (
            decision.lossy.status === "lossy-confirm-required" ||
            decision.lossy.status === "rejected"
          ) {
            expect(decision.lossy.allowSend).toBe(false);
          }

          if (!autoCompressLossy && !lossyConfirmed) {
            expect(decision.lossy.status).not.toBe("lossy-enabled");
          }

          expect(decision.transport.selected).toBe("optical");
          expect(decision.transport.recommended).toBe("optical");

          if (!decision.format.isRasterImage) {
            expect(decision.lossy.requiresExplicitConfirm).toBe(false);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
