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

describe("decision/engine (compression, lossy policy, transport & extensibility)", () => {
  it("selects optimal lossless compression plans across formats and sizes", () => {
    // Empty or disabled compression -> none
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

    // JPEG -> jxl-jpeg lossless (effort 3)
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

    // Already-compressed formats (PNG, PDF, HEIC, Office, MP4) -> skip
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

    // Short compressible text (<= 1024 B) -> brotli Q6; larger -> brotli Q9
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

    // <= 4 MB raster image defaults strictly to lossless original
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

    // <= 4 MB raster image with explicit user opt-in -> lossy-enabled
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

    // <= 4 MB raster image with global autoCompressLossy setting -> lossy-enabled unless user picks original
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

    // > 4 MB raster image (<= 25 MB) MUST block send until explicitly confirmed!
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

    // > 4 MB raster image with explicit confirmation -> allowed in fast mode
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

    // > 4 MB raster image with global autoCompressLossy -> allowed in fast mode
    expect(
      defaultDecisionEngine.decideLossyPolicy({
        kind: "image",
        rawBytes: 6 * MB,
        mime: "image/jpeg",
        autoCompressLossy: true,
      }),
    ).toMatchObject({ status: "lossy-enabled", allowSend: true, originalAllowed: false });

    // > 25 MB raster image -> rejected outright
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

    // Vector SVG is NEVER treated as a raster image: <= 4 MB is lossless, > 4 MB is rejected (not rasterized!)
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

    // Non-raster file > 4 MB -> rejected; multi-file bundle > 8 MB -> rejected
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

  it("agrees cleanly across pre-pack & post-pack transport decisions, framing, and viewport density", () => {
    // 1. Short plain unencrypted URL (60 B) -> acoustic recommended & selected in auto mode, chunk-xor (>57 B)
    const shortUrl = decideTransfer({
      kind: "text",
      rawBytes: 60,
      preferredChannel: "auto",
    });
    expect(shortUrl.transport).toMatchObject({
      recommended: "acoustic",
      selected: "acoustic",
      acousticAllowed: true,
      acousticFraming: "chunk-xor",
      opticalDensity: "robust",
      opticalFraming: "static-qr",
    });
    expect(shortUrl.trace).toEqual({
      formatDetectedBy: "kind",
      compressionRuleId: "brotli-short",
      lossyRuleId: "default-lossless",
      transportRuleId: "default-airgap-transport",
    });

    // 2. Very short plain text (<= 57 B, unnamed) -> compact-text single-frame acoustic fast-path
    const otp = defaultDecisionEngine.decideTransport({
      kind: "text",
      rawBytes: 12,
    });
    expect(otp.acousticFraming).toBe("compact-text");
    expect(otp.selected).toBe("acoustic");

    // 3. Explicit user override to optical for short text is respected
    expect(
      defaultDecisionEngine.decideTransport({
        kind: "text",
        rawBytes: 40,
        preferredChannel: "optical",
      }).selected,
    ).toBe("optical");

    // 4. Medium plain text (200 B): recommended optical, but explicit acoustic allowed (<= 512 B)
    expect(
      defaultDecisionEngine.decideTransport({
        kind: "text",
        rawBytes: 200,
        preferredChannel: "auto",
      }),
    ).toMatchObject({ recommended: "optical", selected: "optical", acousticAllowed: true });
    expect(
      defaultDecisionEngine.decideTransport({
        kind: "text",
        rawBytes: 200,
        preferredChannel: "acoustic",
      }),
    ).toMatchObject({ recommended: "optical", selected: "acoustic", acousticAllowed: true });

    // 5. Encrypted 420 B text exceeds 512 B with 128 B crypto+envelope overhead -> forced optical
    const encryptedBig = defaultDecisionEngine.decideTransport({
      kind: "text",
      rawBytes: 420,
      encrypted: true,
      preferredChannel: "acoustic",
    });
    expect(encryptedBig.acousticAllowed).toBe(false);
    expect(encryptedBig.selected).toBe("optical");
    expect(encryptedBig.acousticFraming).toBeUndefined();

    // 6. Post-pack exact wireBytes (e.g. 520 B raw text compressed down to 300 B wire) allows acoustic
    const postPackCompressed = defaultDecisionEngine.decideTransport({
      kind: "file",
      rawBytes: 800,
      wireBytes: 300,
      preferredChannel: "acoustic",
    });
    expect(postPackCompressed.acousticAllowed).toBe(true);
    expect(postPackCompressed.selected).toBe("acoustic");

    // 7. Large payload optical density adapts to narrow phone (<500px) vs wide desktop (>=500px)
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

    // 8. Negative / NaN rawBytes are normalized safely to 0
    const zeroSafe = defaultDecisionEngine.decideTransport({
      kind: "text",
      rawBytes: Number.NaN,
    });
    expect(zeroSafe.acousticEtaSec["ultra-silent"]).toBe(0);
    expect(zeroSafe.opticalEtaSec.balanced).toBe(0);
  });

  it("supports immutable .extend() custom rules (higher priority & same-priority override) and governs packPayload", async () => {
    const custom = defaultDecisionEngine.extend({
      thresholds: { acousticSweetSpotBytes: 200 },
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
          // Same priority (100) as default-lossless -> later-added custom rule wins!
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
          id: "custom-always-optical",
          priority: 600,
          evaluate(ctx) {
            const base = defaultDecisionEngine.decideTransport(ctx.input);
            return {
              ...base,
              selected: "optical",
              ruleId: "custom-always-optical",
              reason: "Custom policy forces optical transport.",
            };
          },
        },
      ],
    });

    // Default engine remains completely unmutated!
    expect(defaultDecisionEngine.thresholds.acousticSweetSpotBytes).toBe(
      DEFAULT_DECISION_THRESHOLDS.acousticSweetSpotBytes,
    );
    expect(defaultDecisionEngine.decideTransport({ kind: "text", rawBytes: 20 }).selected).toBe(
      "acoustic",
    );

    // Custom engine applies all extended rules
    expect(custom.thresholds.acousticSweetSpotBytes).toBe(200);
    const customDecision = custom.decide({
      kind: "file",
      rawBytes: 4096,
      name: "config.json",
      mime: "application/json",
    });
    expect(customDecision.trace.compressionRuleId).toBe("custom-force-deflate-for-json");
    expect(customDecision.trace.lossyRuleId).toBe("custom-override-same-priority");
    expect(customDecision.trace.transportRuleId).toBe("custom-always-optical");

    // Passing custom engine into real packPayload actually governs the wire codec!
    const jsonBytes = new TextEncoder().encode('{"hello":"sonicdrop","ok":true}\n'.repeat(40));
    const packedWithCustom = await packPayload(
      { kind: "file", data: jsonBytes, name: "config.json", mime: "application/json" },
      { decisionEngine: custom },
    );
    expect(packedWithCustom.metadata.compression).toBe("deflate");
    expect((await unpackPayload(packedWithCustom.bytes)).data).toEqual(jsonBytes);

    // Empty rule set throws clearly
    const emptyEngine = createDecisionEngine({ compressionRules: [] });
    expect(() => emptyEngine.decideCompression({ kind: "text", rawBytes: 10 })).toThrow(
      /No compression decision rule matched/,
    );
  });

  it("property: lossy safety & acoustic cap invariants hold across arbitrary inputs", () => {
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
        fc.constantFrom<"auto" | "acoustic" | "optical">("auto", "acoustic", "optical"),
        fc.option(fc.integer({ min: 320, max: 1920 }), { nil: undefined }),
        (kind, rawBytes, mime, encrypted, autoCompressLossy, lossyConfirmed, preferredChannel, viewportWidthPx) => {
          const input: DecisionInput = {
            kind,
            rawBytes,
            mime,
            encrypted,
            autoCompressLossy,
            lossyConfirmed,
            preferredChannel,
            viewportWidthPx,
          };
          const decision = decideTransfer(input);

          // Invariant 1: confirm-required or rejected MUST never allowSend
          if (
            decision.lossy.status === "lossy-confirm-required" ||
            decision.lossy.status === "rejected"
          ) {
            expect(decision.lossy.allowSend).toBe(false);
          }

          // Invariant 2: default without autoCompressLossy/lossyConfirmed/userImageMode NEVER silently enters lossy-enabled
          if (!autoCompressLossy && !lossyConfirmed) {
            expect(decision.lossy.status).not.toBe("lossy-enabled");
          }

          // Invariant 3: whenever acousticAllowed is false, selected MUST be optical
          if (!decision.transport.acousticAllowed) {
            expect(decision.transport.selected).toBe("optical");
            expect(decision.transport.acousticFraming).toBeUndefined();
          }

          // Invariant 4: non-raster formats never request lossy confirmation
          if (!decision.format.isRasterImage) {
            expect(decision.lossy.requiresExplicitConfirm).toBe(false);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
