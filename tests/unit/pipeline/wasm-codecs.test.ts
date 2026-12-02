import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BROTLI_LARGE_QUALITY,
  BROTLI_SHORT_QUALITY,
  DecompressionLimitError,
  compressBrotli,
  compressJxlJpeg,
  decompressJxlJpeg,
  isJpegMagic,
  isJpegPayload,
  safeDecompressBrotli,
  setWasmCodecLoadersForTests,
} from "../../../src/core/pipeline";
import { sha256Hex, utf8Encode } from "../../../src/core/protocol";

const SAMPLE_JPEG = new Uint8Array(
  readFileSync(path.resolve(import.meta.dirname, "fixtures/sample.jpg")),
);

describe("pipeline/wasm-codecs (Brotli WASM & bit-exact JXL-JPEG)", () => {
  afterEach(() => {
    setWasmCodecLoadersForTests();
  });

  it("detects JPEG magic and payload MIME accurately", () => {
    expect(isJpegMagic(SAMPLE_JPEG)).toBe(true);
    expect(isJpegMagic(new Uint8Array([0xff, 0xd8]))).toBe(false);
    expect(isJpegMagic(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);

    expect(isJpegPayload(SAMPLE_JPEG)).toBe(true);
    expect(isJpegPayload(SAMPLE_JPEG, "image/jpeg")).toBe(true);
    expect(isJpegPayload(SAMPLE_JPEG, "IMAGE/JPG; charset=binary")).toBe(true);
    expect(isJpegPayload(SAMPLE_JPEG, "application/octet-stream")).toBe(true);
    expect(isJpegPayload(SAMPLE_JPEG, "   ")).toBe(true);
    expect(isJpegPayload(SAMPLE_JPEG, "text/plain")).toBe(false);
    expect(isJpegPayload(new Uint8Array([1, 2, 3]), "image/jpeg")).toBe(false);
  });

  it("compresses short ZH+EN snippets and large payloads with Brotli WASM and round-trips bit-exact", async () => {
    expect(await compressBrotli(new Uint8Array(0))).toEqual(new Uint8Array(0));
    expect(await safeDecompressBrotli(new Uint8Array(0))).toEqual(new Uint8Array(0));

    // Short ZH+EN snippet (<= 1024 B -> Q6) shrinks where deflate/zstd expand
    const shortSnippet = utf8Encode(
      "声传 SonicDrop 测试：验证码 482910，会议室 B3-402，链接 https://meet.example.com/room/offline-sync-2026，请确认文档已同步并检查离线模式状态。Please verify SHA-256 checksum before saving.",
    );
    const shortComp = await compressBrotli(shortSnippet);
    expect(shortComp.length).toBeLessThan(shortSnippet.length * 0.9);
    expect(await safeDecompressBrotli(shortComp)).toEqual(shortSnippet);

    // Larger payload (> 1024 B -> Q9) exercises multi-slice streaming decompress (> 4 KiB)
    const largeText = utf8Encode(
      '{"id":"evt_1","status":"verified","channel":"optical","offline":true,"note":"SonicDrop 2.0"}\n'.repeat(
        180,
      ),
    );
    expect(largeText.length).toBeGreaterThan(10_000);
    const largeComp = await compressBrotli(largeText);
    expect(largeComp.length).toBeLessThan(largeText.length * 0.15);
    const restored = await safeDecompressBrotli(largeComp);
    expect(restored).toEqual(largeText);
    expect(sha256Hex(restored)).toBe(sha256Hex(largeText));
  });

  it("selects Q6 for <=1024 B and Q9 for >1024 B via Brotli options", async () => {
    const seenQualities: number[] = [];
    setWasmCodecLoadersForTests({
      brotli: async () => ({
        BrotliStreamResultCode: { ResultSuccess: 1, NeedsMoreInput: 2, NeedsMoreOutput: 3 },
        compress: (buf, opts) => {
          seenQualities.push(opts?.quality ?? -1);
          return buf;
        },
        DecompressStream: class {
          decompress(input: Uint8Array) {
            return { buf: input, code: 1, input_offset: input.length, free: () => {} };
          }
          free() {}
        },
      }),
    });

    await compressBrotli(new Uint8Array(512));
    await compressBrotli(new Uint8Array(2048));
    expect(seenQualities).toEqual([BROTLI_SHORT_QUALITY, BROTLI_LARGE_QUALITY]);
  });

  it("aborts Brotli bombs cleanly with DecompressionLimitError and rejects truncated/corrupt streams", async () => {
    const bomb = await compressBrotli(new Uint8Array(256 * 1024));
    expect(bomb.length).toBeLessThan(512);

    await expect(safeDecompressBrotli(bomb, 4096)).rejects.toBeInstanceOf(DecompressionLimitError);
    await expect(safeDecompressBrotli(bomb, -1)).rejects.toThrow(RangeError);
    await expect(safeDecompressBrotli(bomb, 1.5)).rejects.toThrow(RangeError);
    await expect(safeDecompressBrotli(bomb.subarray(0, 4))).rejects.toThrow(/truncated|incomplete|failed/i);
    await expect(safeDecompressBrotli(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).rejects.toThrow();
  });

  it("losslessly recompresses real JPEG via JXL-JPEG and restores 100% bit-exact SHA-256", async () => {
    const expectedHash = sha256Hex(SAMPLE_JPEG);
    const jxlBytes = await compressJxlJpeg(SAMPLE_JPEG);
    expect(jxlBytes).not.toBeNull();
    expect(jxlBytes!.byteLength).toBeLessThan(SAMPLE_JPEG.byteLength * 0.95);

    const restored = await decompressJxlJpeg(jxlBytes!);
    expect(restored.byteLength).toBe(SAMPLE_JPEG.byteLength);
    expect(sha256Hex(restored)).toBe(expectedHash);
    expect(restored).toEqual(SAMPLE_JPEG);

    // Enforces maxBytes decompression limit and input validation
    await expect(decompressJxlJpeg(jxlBytes!, 1024)).rejects.toBeInstanceOf(
      DecompressionLimitError,
    );
    await expect(decompressJxlJpeg(jxlBytes!, -1)).rejects.toThrow(RangeError);
    await expect(decompressJxlJpeg(new Uint8Array(0))).rejects.toThrow(/empty/i);
  });

  it("gracefully returns null when JXL-JPEG input is non-JPEG, SIMD unsupported, savings <5%, or loader fails", async () => {
    expect(await compressJxlJpeg(new Uint8Array([1, 2, 3, 4]))).toBeNull();

    setWasmCodecLoadersForTests({
      jxlJpeg: async () => ({
        supported: async () => false,
        recompress: async () => ({ bytes: new Uint8Array(10) }),
        restore: async () => ({ bytes: new Uint8Array(10) }),
      }),
    });
    expect(await compressJxlJpeg(SAMPLE_JPEG)).toBeNull();

    setWasmCodecLoadersForTests({
      jxlJpeg: async () => ({
        supported: async () => true,
        recompress: async () => ({ bytes: new Uint8Array(SAMPLE_JPEG.length) }),
        restore: async () => ({ bytes: SAMPLE_JPEG }),
      }),
    });
    expect(await compressJxlJpeg(SAMPLE_JPEG)).toBeNull();

    setWasmCodecLoadersForTests({
      jxlJpeg: async () => {
        throw new Error("WASM load failed");
      },
    });
    expect(await compressJxlJpeg(SAMPLE_JPEG)).toBeNull();
  });
});
