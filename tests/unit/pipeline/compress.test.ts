import { deflateSync } from "fflate";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DecompressionLimitError,
  MAX_DECOMPRESSED_BYTES,
  isIncompressibleMime,
  safeInflate,
  smartCompress,
} from "../../../src/core/pipeline/compress";

describe("pipeline/compress", () => {
  it("classifies incompressible and compressible MIME types accurately", () => {
    for (const mime of [
      "image/jpeg",
      "image/jpg",
      "IMAGE/PNG",
      "image/webp; charset=binary",
      "image/avif",
      "image/heic",
      "image/heif",
      "application/zip",
      "application/gzip",
      "application/x-gzip",
      "application/x-7z-compressed",
      "application/vnd.rar",
      "application/x-rar-compressed",
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "video/mp4",
      "audio/mpeg",
    ]) {
      expect(isIncompressibleMime(mime), mime).toBe(true);
    }

    for (const mime of [
      undefined,
      "",
      "   ",
      "text/plain",
      "text/plain; charset=utf-8",
      "application/json",
      "image/svg+xml",
      "application/octet-stream",
    ]) {
      expect(isIncompressibleMime(mime), String(mime)).toBe(false);
    }
  });

  it("compresses repetitive data and skips incompressible or tiny payloads", () => {
    const repetitive = new TextEncoder().encode("SonicDrop ultrasonic transfer! ".repeat(50));
    const res = smartCompress(repetitive, { mime: "text/plain" });
    expect(res.compression).toBe("deflate");
    expect(res.data.length).toBeLessThan(repetitive.length * 0.5);
    expect(safeInflate(res.data)).toEqual(repetitive);

    // Empty payload skips compression.
    const empty = smartCompress(new Uint8Array(0));
    expect(empty.compression).toBe("none");
    expect(empty.data.length).toBe(0);

    // forceNone skips compression even when highly compressible.
    const forced = smartCompress(repetitive, { forceNone: true });
    expect(forced.compression).toBe("none");
    expect(forced.data).toEqual(repetitive);

    // Incompressible MIME skips compression.
    const asJpeg = smartCompress(repetitive, { mime: "image/jpeg" });
    expect(asJpeg.compression).toBe("none");
    expect(asJpeg.data).toEqual(repetitive);

    // Pseudo-random data does not gain >=5% so smartCompress falls back to none.
    const incompressible = new Uint8Array(256);
    let state = 0x12345678;
    for (let i = 0; i < incompressible.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      incompressible[i] = (state >>> 24) & 0xff;
    }
    const rnd = smartCompress(incompressible, { mime: "application/octet-stream" });
    expect(rnd.compression).toBe("none");
    expect(rnd.data).toEqual(incompressible);
  });

  it("handles empty, multi-slice (>4 KiB), and invalid deflate inputs", () => {
    expect(safeInflate(new Uint8Array(0))).toEqual(new Uint8Array(0));
    expect(safeInflate(deflateSync(new Uint8Array(0)))).toEqual(new Uint8Array(0));

    // Create a deflated payload larger than the 4096 B slice size to exercise multi-slice streaming.
    const mixed = new Uint8Array(24_000);
    let s = 987654321;
    for (let i = 0; i < mixed.length; i++) {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      mixed[i] = i % 3 === 0 ? 0x41 : (s >>> 16) & 0xff;
    }
    const deflated = deflateSync(mixed, { level: 1 });
    expect(deflated.length).toBeGreaterThan(4096);
    expect(safeInflate(deflated)).toEqual(mixed);

    // Truncated deflate stream is rejected.
    const truncated = deflated.subarray(0, 12);
    expect(() => safeInflate(truncated)).toThrow();

    // Corrupt bytes are rejected.
    expect(() => safeInflate(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toThrow();

    // Invalid maxBytes argument is rejected.
    expect(() => safeInflate(deflated, -1)).toThrow(RangeError);
    expect(() => safeInflate(deflated, 1.5)).toThrow(RangeError);
  });

  it("aborts deflate bombs cleanly with DecompressionLimitError", () => {
    // 512 KiB of zeroes compresses to ~550 bytes (~950x expansion).
    const bomb = deflateSync(new Uint8Array(512 * 1024), { level: 9 });
    expect(bomb.length).toBeLessThan(2048);
    expect(MAX_DECOMPRESSED_BYTES).toBe(16 * 1024 * 1024);

    let caught: unknown;
    try {
      safeInflate(bomb, 4096);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DecompressionLimitError);
    if (caught instanceof DecompressionLimitError) {
      expect(caught.maxBytes).toBe(4096);
      expect(caught.actualBytes).toBeGreaterThan(4096);
    }
  });

  it("property: smartCompress + safeInflate is lossless for arbitrary byte arrays", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 2048 }), (bytes) => {
        const res = smartCompress(bytes);
        const restored = res.compression === "deflate" ? safeInflate(res.data) : res.data;
        expect(restored).toEqual(bytes);
      }),
      { numRuns: 50 },
    );
  });
});
