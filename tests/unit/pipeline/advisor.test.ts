import { describe, expect, it } from "vitest";
import {
  ACOUSTIC_HARD_CAP_BYTES,
  ACOUSTIC_SOFT_CAP_BYTES,
  ACOUSTIC_SWEET_SPOT_BYTES,
  adviseTransport,
} from "../../../src/core/pipeline/advisor";

describe("pipeline/advisor", () => {
  it("recommends acoustic in the <= 120 B sweet spot", () => {
    expect(ACOUSTIC_SWEET_SPOT_BYTES).toBe(120);
    expect(ACOUSTIC_HARD_CAP_BYTES).toBe(512);

    const empty = adviseTransport(0, "text");
    expect(empty.recommended).toBe("acoustic");
    expect(empty.acousticAllowed).toBe(true);
    expect(empty.acousticEtaSec["ultra-silent"]).toBe(0);
    expect(empty.opticalEtaSec.balanced).toBe(0);

    const small = adviseTransport(ACOUSTIC_SWEET_SPOT_BYTES, "text");
    expect(small.recommended).toBe("acoustic");
    expect(small.acousticAllowed).toBe(true);
    expect(small.acousticHardCapBytes).toBe(ACOUSTIC_HARD_CAP_BYTES);
    expect(small.reason).toContain("sweet spot");
  });

  it("recommends optical for 121..512 B while keeping acoustic allowed", () => {
    const medium = adviseTransport(ACOUSTIC_SWEET_SPOT_BYTES + 1, "text");
    expect(medium.recommended).toBe("optical");
    expect(medium.acousticAllowed).toBe(true);
    expect(medium.opticalEtaSec.balanced).toBeLessThan(medium.acousticEtaSec["fast-silent"]);

    const softEdge = adviseTransport(ACOUSTIC_SOFT_CAP_BYTES, "file");
    expect(softEdge.recommended).toBe("optical");
    expect(softEdge.acousticAllowed).toBe(true);

    const largeAllowed = adviseTransport(ACOUSTIC_HARD_CAP_BYTES, "image");
    expect(largeAllowed.recommended).toBe("optical");
    expect(largeAllowed.acousticAllowed).toBe(true);
    expect(largeAllowed.reason).toContain(`${ACOUSTIC_HARD_CAP_BYTES} B`);
  });

  it("disallows acoustic above the 512 B compressed hard cap", () => {
    const huge = adviseTransport(ACOUSTIC_HARD_CAP_BYTES + 1, "bundle");
    expect(huge.recommended).toBe("optical");
    expect(huge.acousticAllowed).toBe(false);
    expect(huge.reason).toContain("exceeds");
  });

  it("preserves monotonic profile ETA ordering and validates inputs", () => {
    const a = adviseTransport(300, "file");
    expect(a.acousticEtaSec["robust-silent"]).toBeGreaterThan(a.acousticEtaSec["ultra-silent"]);
    expect(a.acousticEtaSec["ultra-silent"]).toBe(a.acousticEtaSec["high-silent"]);
    expect(a.acousticEtaSec["ultra-silent"]).toBeGreaterThan(a.acousticEtaSec["fast-silent"]);

    const big = adviseTransport(50_000, "file");
    expect(big.opticalEtaSec.robust).toBeGreaterThan(big.opticalEtaSec.balanced);
    expect(big.opticalEtaSec.balanced).toBeGreaterThan(big.opticalEtaSec.turbo);

    expect(() => adviseTransport(-1, "text")).toThrow(RangeError);
    expect(() => adviseTransport(Number.NaN, "text")).toThrow(RangeError);
    expect(() => adviseTransport(Number.POSITIVE_INFINITY, "text")).toThrow(RangeError);
  });
});
