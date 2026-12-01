import { describe, expect, it } from "vitest";
import {
  DEFAULT_OPTICAL_DENSITY,
  OPTICAL_DENSITIES,
  OPTICAL_DENSITY_LIST,
  estimateOpticalEtaSec,
  getOpticalPreset,
  recommendOpticalDensity,
} from "../../../src/core/optical";

describe("optical density presets", () => {
  it("defines robust, balanced, and turbo presets with valid RaptorQ MTUs", () => {
    expect(DEFAULT_OPTICAL_DENSITY).toBe("balanced");
    expect(OPTICAL_DENSITY_LIST.map((p) => p.id)).toEqual(["robust", "balanced", "turbo"]);

    for (const preset of OPTICAL_DENSITY_LIST) {
      expect(getOpticalPreset(preset.id)).toEqual(OPTICAL_DENSITIES[preset.id]);
      expect(preset.mtu).toBeGreaterThanOrEqual(64);
      expect(preset.mtu % 8).toBe(0);
      expect(preset.ecc).toBe("L");
      expect(preset.border).toBe(4);
      expect(preset.targetFps).toBeGreaterThanOrEqual(8);
      expect(preset.singleFrameMaxBytes).toBeGreaterThanOrEqual(preset.mtu);
    }

    expect(OPTICAL_DENSITIES.robust.mtu).toBe(320);
    expect(OPTICAL_DENSITIES.robust.targetFps).toBe(8);
    expect(OPTICAL_DENSITIES.balanced.mtu).toBe(640);
    expect(OPTICAL_DENSITIES.balanced.targetFps).toBe(12);
    expect(OPTICAL_DENSITIES.balanced.singleFrameMaxBytes).toBe(680);
    expect(OPTICAL_DENSITIES.turbo.mtu).toBe(1096);
    expect(OPTICAL_DENSITIES.turbo.targetFps).toBe(12);
    expect(OPTICAL_DENSITIES.turbo.singleFrameMaxBytes).toBe(1140);
  });

  it("recommends density tiers based on payload size and viewport width", () => {
    expect(recommendOpticalDensity(0)).toBe("robust");
    expect(recommendOpticalDensity(-50)).toBe("robust");
    expect(recommendOpticalDensity(Number.NaN)).toBe("robust");
    expect(recommendOpticalDensity(512)).toBe("robust");
    expect(recommendOpticalDensity(1_024)).toBe("robust");
    expect(recommendOpticalDensity(1_025)).toBe("balanced");
    expect(recommendOpticalDensity(32_768)).toBe("balanced");
    expect(recommendOpticalDensity(32_769)).toBe("turbo");
    expect(recommendOpticalDensity(1_048_576)).toBe("turbo");

    // Narrow phone screens (< 500 px) stay on "balanced" for large payloads so modules stay crisp.
    expect(recommendOpticalDensity(100_000, 390)).toBe("balanced");
    expect(recommendOpticalDensity(100_000, 499)).toBe("balanced");
    expect(recommendOpticalDensity(100_000, 500)).toBe("turbo");
    expect(recommendOpticalDensity(100_000, 1280)).toBe("turbo");
    expect(recommendOpticalDensity(100_000, 0)).toBe("turbo");
    expect(recommendOpticalDensity(100_000, Number.NaN)).toBe("turbo");
  });

  it("estimates optical transfer ETA across single-frame and multi-frame sizes", () => {
    expect(estimateOpticalEtaSec(0)).toBe(0);
    expect(estimateOpticalEtaSec(-10, "robust")).toBe(0);
    expect(estimateOpticalEtaSec(Number.POSITIVE_INFINITY, "turbo")).toBe(0);

    // Single-frame fast-path
    expect(estimateOpticalEtaSec(200, "robust")).toBe(0.5);
    expect(estimateOpticalEtaSec(680)).toBe(0.5);
    expect(estimateOpticalEtaSec(1_140, "turbo")).toBe(0.5);

    // Multi-frame scaling: higher throughput presets finish large payloads faster
    const etaRobust = estimateOpticalEtaSec(100_000, "robust");
    const etaBalanced = estimateOpticalEtaSec(100_000, "balanced");
    const etaTurbo = estimateOpticalEtaSec(100_000, "turbo");
    expect(etaRobust).toBeGreaterThan(etaBalanced);
    expect(etaBalanced).toBeGreaterThan(etaTurbo);
    expect(etaTurbo).toBeGreaterThan(5);
  });
});
