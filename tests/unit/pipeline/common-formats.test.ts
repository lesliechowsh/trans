import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decideTransfer, type FormatCategory } from "../../../src/core/decision";
import { decodeEnvelope, packPayload, unpackPayload } from "../../../src/core/pipeline";
import { sha256Hex, utf8Encode } from "../../../src/core/protocol";
import type { CompressionCodec } from "../../../src/core/protocol/types";

const SAMPLE_JPEG = new Uint8Array(
  readFileSync(path.resolve(import.meta.dirname, "fixtures/sample.jpg")),
);
const SAMPLE_WASM = new Uint8Array(
  readFileSync(path.resolve(process.cwd(), "node_modules/raptorq/raptorq_bg.wasm")),
);

function buildWithMagic(magic: readonly number[], totalLength: number, seed = 0x51a7): Uint8Array {
  const out = new Uint8Array(totalLength);
  out.set(magic, 0);
  let state = seed >>> 0;
  for (let i = magic.length; i < totalLength; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

describe("pipeline/common-formats (end-to-end 100% bit-exact SHA-256 matrix)", () => {
  it("round-trips short text / OTP / URL / ZH+EN snippet with bit-exact integrity", async () => {
    const samples = [
      { label: "OTP", text: "482910", expectFraming: "static-qr" as const },
      { label: "Short URL", text: "https://lesliechowsh.github.io/trans/?id=abc123", expectFraming: "static-qr" as const },
      {
        label: "ZH+EN snippet",
        text: "光传 Trans 测试：验证码 482910，会议室 B3-402，链接 https://meet.example.com/room/offline-sync-2026，请确认文档已同步并检查离线模式状态。Please verify SHA-256 checksum before saving.",
        expectFraming: "static-qr" as const,
      },
    ];

    for (const sample of samples) {
      const raw = utf8Encode(sample.text);
      const decision = decideTransfer({
        kind: "text",
        rawBytes: raw.length,
        bytes: raw,
        mime: "text/plain",
      });
      expect(decision.format.category, sample.label).toBe("text");
      expect(decision.lossy.status, sample.label).toBe("lossless");
      expect(decision.transport.recommended, sample.label).toBe("optical");
      expect(decision.transport.opticalFraming, sample.label).toBe(sample.expectFraming);

      const packed = await packPayload({ kind: "text", text: sample.text });
      const unpacked = await unpackPayload(packed.bytes);
      expect(unpacked.text, sample.label).toBe(sample.text);
      expect(unpacked.sha256, sample.label).toBe(sha256Hex(raw));
      if (sample.label === "ZH+EN snippet") {
        // Brotli static dictionary shrinks short ZH+EN snippets where deflate/zstd expand
        expect(packed.metadata.compression).toBe("brotli");
        const decodedEnv = decodeEnvelope(packed.bytes);
        expect(decodedEnv.body.length).toBeLessThan(raw.length * 0.9);
        const uncompressed = await packPayload({ kind: "text", text: sample.text }, { compress: false });
        expect(packed.bytes.length).toBeLessThan(uncompressed.bytes.length);
      }
    }
  });

  it("classifies, plans, packs, and restores ALL common real-world user file formats bit-exact", async () => {
    const markdownBytes = utf8Encode(
      "# SonicDrop 发布说明\n\n- 支持纯离线无声超声波与光码互传。\n- 默认 100% 无损原样传输。\n".repeat(40),
    );
    const csvBytes = utf8Encode(
      "id,name,bytes,status,duration_ms\n" +
        Array.from({ length: 120 }, (_, i) => `${i + 1},file_${i}.png,${1024 * (i + 1)},verified,${150 + i}`).join("\n"),
    );
    const tsBytes = utf8Encode(
      'export interface TransferResult { readonly ok: boolean; readonly sha256: string; readonly bytes: number; }\n'.repeat(
        60,
      ),
    );
    const jsonBytes = utf8Encode(
      JSON.stringify(
        Array.from({ length: 80 }, (_, i) => ({
          id: `item_${i}`,
          channel: i % 2 === 0 ? "acoustic" : "optical",
          verified: true,
          tags: ["offline", "pwa", "lossless"],
        })),
      ),
    );
    const svgBytes = utf8Encode(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">${'<circle cx="120" cy="120" r="80" fill="#3ee9d6" opacity="0.25"/>'.repeat(
        80,
      )}</svg>`,
    );

    const pngBytes = buildWithMagic([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 2048, 11);
    const webpBytes = buildWithMagic(
      [0x52, 0x49, 0x46, 0x46, 0x00, 0x08, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
      2048,
      22,
    );
    const gifBytes = buildWithMagic([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 1024, 33);
    const heicBytes = buildWithMagic(
      [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63],
      2048,
      44,
    );
    const pdfBytes = buildWithMagic([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37], 2048, 55);
    const docxBytes = buildWithMagic([0x50, 0x4b, 0x03, 0x04], 2048, 66);
    const xlsxBytes = buildWithMagic([0x50, 0x4b, 0x03, 0x04], 2048, 67);
    const pptxBytes = buildWithMagic([0x50, 0x4b, 0x03, 0x04], 2048, 68);
    const zipBytes = buildWithMagic([0x50, 0x4b, 0x03, 0x04], 2048, 77);
    const gzipBytes = buildWithMagic([0x1f, 0x8b, 0x08, 0x00], 2048, 78);
    const sevenZBytes = buildWithMagic([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], 2048, 79);
    const mp3Bytes = buildWithMagic([0x49, 0x44, 0x33, 0x04, 0x00, 0x00], 2048, 88);
    const mp4Bytes = buildWithMagic(
      [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d],
      2048,
      99,
    );

    const matrix: Array<{
      label: string;
      kind: "file" | "image";
      name: string;
      mime: string;
      data: Uint8Array;
      expectedCategory: FormatCategory;
      expectedCompression: CompressionCodec;
      expectSmaller: boolean;
      expectRaster?: boolean;
    }> = [
      {
        label: "Markdown (.md)",
        kind: "file",
        name: "release-notes.md",
        mime: "",
        data: markdownBytes,
        expectedCategory: "text",
        expectedCompression: "brotli",
        expectSmaller: true,
      },
      {
        label: "CSV (.csv)",
        kind: "file",
        name: "export.csv",
        mime: "text/csv",
        data: csvBytes,
        expectedCategory: "code",
        expectedCompression: "brotli",
        expectSmaller: true,
      },
      {
        label: "TypeScript (.ts)",
        kind: "file",
        name: "engine.ts",
        mime: "",
        data: tsBytes,
        expectedCategory: "code",
        expectedCompression: "brotli",
        expectSmaller: true,
      },
      {
        label: "JSON (.json)",
        kind: "file",
        name: "config.json",
        mime: "application/json",
        data: jsonBytes,
        expectedCategory: "code",
        expectedCompression: "brotli",
        expectSmaller: true,
      },
      {
        label: "Vector SVG (.svg)",
        kind: "image",
        name: "diagram.svg",
        mime: "image/svg+xml",
        data: svgBytes,
        expectedCategory: "svg",
        expectedCompression: "brotli",
        expectSmaller: true,
        expectRaster: false,
      },
      {
        label: "Real JPEG photo (.jpg)",
        kind: "image",
        name: "photo.jpg",
        mime: "image/jpeg",
        data: SAMPLE_JPEG,
        expectedCategory: "jpeg",
        expectedCompression: "jxl-jpeg",
        expectSmaller: true,
        expectRaster: true,
      },
      {
        label: "PNG screenshot (.png)",
        kind: "image",
        name: "screen.png",
        mime: "image/png",
        data: pngBytes,
        expectedCategory: "png",
        expectedCompression: "none",
        expectSmaller: false,
        expectRaster: true,
      },
      {
        label: "WebP image (.webp)",
        kind: "image",
        name: "sticker.webp",
        mime: "image/webp",
        data: webpBytes,
        expectedCategory: "webp",
        expectedCompression: "none",
        expectSmaller: false,
        expectRaster: true,
      },
      {
        label: "GIF animation (.gif)",
        kind: "image",
        name: "loop.gif",
        mime: "image/gif",
        data: gifBytes,
        expectedCategory: "gif",
        expectedCompression: "none",
        expectSmaller: false,
        expectRaster: true,
      },
      {
        label: "iPhone HEIC (.heic with empty MIME)",
        kind: "image",
        name: "IMG_9012.HEIC",
        mime: "",
        data: heicBytes,
        expectedCategory: "heic",
        expectedCompression: "none",
        expectSmaller: false,
        expectRaster: true,
      },
      {
        label: "PDF document (.pdf)",
        kind: "file",
        name: "contract.pdf",
        mime: "application/pdf",
        data: pdfBytes,
        expectedCategory: "pdf",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "Office DOCX (.docx)",
        kind: "file",
        name: "proposal.docx",
        mime: "",
        data: docxBytes,
        expectedCategory: "office",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "Office XLSX (.xlsx)",
        kind: "file",
        name: "budget.xlsx",
        mime: "",
        data: xlsxBytes,
        expectedCategory: "office",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "Office PPTX (.pptx)",
        kind: "file",
        name: "deck.pptx",
        mime: "",
        data: pptxBytes,
        expectedCategory: "office",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "ZIP archive (.zip)",
        kind: "file",
        name: "assets.zip",
        mime: "",
        data: zipBytes,
        expectedCategory: "archive",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "GZIP archive (.gz)",
        kind: "file",
        name: "logs.tar.gz",
        mime: "",
        data: gzipBytes,
        expectedCategory: "archive",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "7z archive (.7z)",
        kind: "file",
        name: "backup.7z",
        mime: "",
        data: sevenZBytes,
        expectedCategory: "archive",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "MP3 audio (.mp3)",
        kind: "file",
        name: "voice.mp3",
        mime: "",
        data: mp3Bytes,
        expectedCategory: "audio",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "MP4 video (.mp4)",
        kind: "file",
        name: "demo.mp4",
        mime: "",
        data: mp4Bytes,
        expectedCategory: "video",
        expectedCompression: "none",
        expectSmaller: false,
      },
      {
        label: "Binary WASM (.wasm)",
        kind: "file",
        name: "raptorq_bg.wasm",
        mime: "",
        data: SAMPLE_WASM,
        expectedCategory: "wasm",
        expectedCompression: "brotli",
        expectSmaller: true,
      },
    ];

    for (const item of matrix) {
      const expectedHash = sha256Hex(item.data);
      const decision = decideTransfer({
        kind: item.kind,
        rawBytes: item.data.byteLength,
        bytes: item.data,
        name: item.name,
        mime: item.mime,
      });

      expect(decision.format.category, item.label).toBe(item.expectedCategory);
      if (item.expectRaster !== undefined) {
        expect(decision.format.isRasterImage, item.label).toBe(item.expectRaster);
      }
      expect(decision.lossy.status, item.label).toBe("lossless");

      const packed = await packPayload({
        kind: item.kind,
        data: item.data,
        name: item.name,
        mime: item.mime || undefined,
      });
      expect(packed.metadata.compression, item.label).toBe(item.expectedCompression);
      if (item.expectSmaller) {
        expect(packed.bytes.byteLength, item.label).toBeLessThan(item.data.byteLength);
      }

      const unpacked = await unpackPayload(packed.bytes);
      expect(unpacked.sha256, item.label).toBe(expectedHash);
      expect(unpacked.data, item.label).toEqual(item.data);
    }
  });

  it("round-trips a mixed multi-file bundle (.md + .json + real .jpg) and AES-256-GCM encrypted payload bit-exact", async () => {
    const md = utf8Encode("# Summary\nAll items verified.\n".repeat(12));
    const json = utf8Encode('{"version":3,"lossless":true}');
    const bundlePacked = await packPayload(
      {
        kind: "bundle",
        name: "mixed-kit.zip",
        files: [
          { name: "README.md", data: md },
          { name: "meta.json", data: json },
          { name: "photo.jpg", data: SAMPLE_JPEG },
        ],
      },
      { passphrase: "bundle-secret-password" },
    );

    expect(bundlePacked.metadata.kind).toBe("bundle");
    expect(bundlePacked.metadata.encrypted).toBe(true);
    expect(bundlePacked.metadata.fileCount).toBe(3);

    const unpacked = await unpackPayload(bundlePacked.bytes, {
      passphrase: "bundle-secret-password",
    });
    expect(unpacked.sha256).toBe(bundlePacked.sha256);
    expect(unpacked.files).toHaveLength(3);
    expect(unpacked.files!.map((f) => f.name)).toEqual(["README.md", "meta.json", "photo.jpg"]);
    expect(unpacked.files![0]!.data).toEqual(md);
    expect(unpacked.files![1]!.data).toEqual(json);
    expect(sha256Hex(unpacked.files![2]!.data)).toBe(sha256Hex(SAMPLE_JPEG));
  });
});
