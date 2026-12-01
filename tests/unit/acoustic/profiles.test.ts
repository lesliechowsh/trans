import { describe, expect, it } from "vitest";
import {
  ACOUSTIC_PROFILES,
  ALL_ACOUSTIC_PROFILE_IDS,
  DEFAULT_ACOUSTIC_PROFILE,
  GGWAVE_BIN_HZ,
  MAX_SAFE_VOLUME,
  MIN_SAFE_VOLUME,
  clampSafeVolume,
  estimateDurationSec,
  getAcousticProfile,
  ggwaveEccBytes,
  profileBandwidthHz,
} from "../../../src/core/acoustic/profiles";

describe("acoustic/profiles", () => {
  it("defines all four silent profiles above 18.5 kHz with safe drive volumes", () => {
    expect(DEFAULT_ACOUSTIC_PROFILE).toBe("ultra-silent");
    expect(ALL_ACOUSTIC_PROFILE_IDS).toEqual([
      "ultra-silent",
      "high-silent",
      "fast-silent",
      "robust-silent",
    ]);

    for (const id of ALL_ACOUSTIC_PROFILE_IDS) {
      const profile = getAcousticProfile(id);
      expect(profile).toBe(ACOUSTIC_PROFILES[id]);
      const bw = profileBandwidthHz(profile);
      expect(bw.minHz).toBeGreaterThanOrEqual(18_500);
      expect(bw.maxHz).toBeLessThanOrEqual(20_100);
      expect(bw.spanHz).toBeCloseTo((profile.binCount - 1) * GGWAVE_BIN_HZ, 4);
      expect(profile.defaultVolume).toBeGreaterThanOrEqual(MIN_SAFE_VOLUME);
      expect(profile.defaultVolume).toBeLessThanOrEqual(MAX_SAFE_VOLUME);
      expect(profile.highPassCutoffHz).toBeLessThan(bw.minHz);
      expect(profile.highPassCutoffHz).toBeGreaterThanOrEqual(18_000);
    }
  });

  it("uses single-tone zero-IMD modulation for default, high-silent and robust-silent", () => {
    expect(getAcousticProfile("ultra-silent").simultaneousTones).toBe(1);
    expect(getAcousticProfile("high-silent").simultaneousTones).toBe(1);
    expect(getAcousticProfile("robust-silent").simultaneousTones).toBe(1);
    expect(getAcousticProfile("fast-silent").simultaneousTones).toBe(2);
  });

  it("clamps drive volume strictly to speaker-linear bounds [5, 25]", () => {
    expect(clampSafeVolume(0)).toBe(MIN_SAFE_VOLUME);
    expect(clampSafeVolume(-10)).toBe(MIN_SAFE_VOLUME);
    expect(clampSafeVolume(18)).toBe(18);
    expect(clampSafeVolume(18.6)).toBe(19);
    expect(clampSafeVolume(50)).toBe(MAX_SAFE_VOLUME);
    expect(clampSafeVolume(100)).toBe(MAX_SAFE_VOLUME);
    expect(clampSafeVolume(Number.NaN)).toBe(18);
    expect(clampSafeVolume(Number.POSITIVE_INFINITY, 15)).toBe(15);
    expect(clampSafeVolume(Number.NEGATIVE_INFINITY, 99)).toBe(MAX_SAFE_VOLUME);
    expect(clampSafeVolume(Number.NaN, 1)).toBe(MIN_SAFE_VOLUME);
  });

  it("matches ggwave Reed-Solomon parity byte counts exactly", () => {
    expect(ggwaveEccBytes(0)).toBe(0);
    expect(ggwaveEccBytes(-5)).toBe(0);
    expect(ggwaveEccBytes(1)).toBe(2);
    expect(ggwaveEccBytes(3)).toBe(2);
    expect(ggwaveEccBytes(4)).toBe(4);
    expect(ggwaveEccBytes(9)).toBe(4);
    expect(ggwaveEccBytes(16)).toBe(6);
    expect(ggwaveEccBytes(32)).toBe(12);
    expect(ggwaveEccBytes(64)).toBe(24);
    expect(ggwaveEccBytes(96)).toBe(38);
  });

  it("computes exact fixed-length transmission durations matching ggwave C++", () => {
    const ultra = getAcousticProfile("ultra-silent");
    const fast = getAcousticProfile("fast-silent");
    const robust = getAcousticProfile("robust-silent");

    expect(estimateDurationSec(ultra, 0, 1)).toBe(0);
    expect(estimateDurationSec(ultra, 32, 0)).toBe(0);
    // 16 B + 6 ECC = 22 B -> 2 * 22 * 3 = 132 frames * 1024 / 48000 = 2.816 s
    expect(estimateDurationSec(ultra, 16, 1)).toBeCloseTo(2.816, 3);
    // 64 B + 24 ECC = 88 B -> 11.264 s for MT_FASTEST, 5.632 s for DT_FASTEST
    expect(estimateDurationSec(ultra, 64, 1)).toBeCloseTo(11.264, 3);
    expect(estimateDurationSec(fast, 64, 1)).toBeCloseTo(5.632, 3);
    expect(estimateDurationSec(robust, 64, 1)).toBeCloseTo(22.528, 3);
    // Multi-frame includes inter-frame gaps
    expect(estimateDurationSec(ultra, 32, 2, 0.3)).toBeCloseTo(5.632 * 2 + 0.3, 3);
    expect(estimateDurationSec(ultra, 32, 2, -1)).toBeCloseTo(5.632 * 2, 3);
  });
});
