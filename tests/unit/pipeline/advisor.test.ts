import { describe, expect, it } from "vitest";
import {
  OPTICAL_THROUGHPUT_BPS,
  adviseTransport,
  estimateOpticalTransportEta,
} from "../../../src/core/pipeline/advisor";

describe("pipeline/advisor", () => {
  it("selects robust optical preset & static-qr framing for compact payloads", () => {
    const empty = adviseTransport(0, "text");
    expect(empty.recommended).toBe("optical");
    expect(empty.opticalDensity).toBe("robust");
    expect(empty.opticalFraming).toBe("static-qr");
    expect(empty.opticalEtaSec.balanced).toBe(0);
    expect(empty.reason).toContain("static QR");

    const small = adviseTransport(300, "text");
    expect(small.recommended).toBe("optical");
    expect(small.opticalDensity).toBe("robust");
    expect(small.opticalFraming).toBe("static-qr");
    expect(small.opticalEtaSec.robust).toBeGreaterThanOrEqual(0.2);
  });

  it("switches to fountain-qr framing and adaptive density for medium & large payloads", () => {
    const medium = adviseTransport(600, "text");
    expect(medium.opticalDensity).toBe("robust");
    expect(medium.opticalFraming).toBe("fountain-qr");
    expect(medium.reason).toContain("fountain QR");

    const midBalanced = adviseTransport(16_384, "file");
    expect(midBalanced.opticalDensity).toBe("balanced");
    expect(midBalanced.opticalFraming).toBe("fountain-qr");

    const phoneLarge = adviseTransport(100_000, "image", 390);
    expect(phoneLarge.opticalDensity).toBe("balanced");

    const desktopLarge = adviseTransport(100_000, "image", 1280);
    expect(desktopLarge.opticalDensity).toBe("turbo");
  });

  it("preserves monotonic optical ETA ordering and validates inputs", () => {
    const big = adviseTransport(50_000, "file");
    expect(OPTICAL_THROUGHPUT_BPS.turbo).toBeGreaterThan(OPTICAL_THROUGHPUT_BPS.balanced);
    expect(big.opticalEtaSec.robust).toBeGreaterThan(big.opticalEtaSec.balanced);
    expect(big.opticalEtaSec.balanced).toBeGreaterThan(big.opticalEtaSec.turbo);
    expect(estimateOpticalTransportEta(0, 1000)).toBe(0);

    expect(() => adviseTransport(-1, "text")).toThrow(RangeError);
    expect(() => adviseTransport(Number.NaN, "text")).toThrow(RangeError);
    expect(() => adviseTransport(Number.POSITIVE_INFINITY, "text")).toThrow(RangeError);
  });
});
