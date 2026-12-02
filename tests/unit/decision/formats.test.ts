import { describe, expect, it } from "vitest";
import { classifyFormat, type FormatCategory } from "../../../src/core/decision";
import { utf8Encode } from "../../../src/core/protocol";

function asciiBytes(text: string, padTo = 0): Uint8Array {
  const encoded = utf8Encode(text);
  if (padTo <= encoded.length) return encoded;
  const out = new Uint8Array(padTo);
  out.set(encoded, 0);
  return out;
}

function ftypBytes(brand: string): Uint8Array {
  const out = new Uint8Array(16);
  out.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0); // size + "ftyp"
  for (let i = 0; i < 4; i++) {
    out[8 + i] = brand.charCodeAt(i);
  }
  return out;
}

describe("decision/formats (classifyFormat)", () => {
  it("detects every binary/media/document format accurately from magic bytes even with empty MIME", () => {
    const bmpHeader = new Uint8Array(16);
    bmpHeader[0] = 0x42; // 'B'
    bmpHeader[1] = 0x4d; // 'M'
    bmpHeader[2] = 0x36; // file size bytes
    // bytes 6..9 remain 0x00 reserved

    const cases: Array<{
      label: string;
      bytes: Uint8Array;
      name?: string;
      mime?: string;
      expected: FormatCategory;
      compressible: boolean;
      isRasterImage: boolean;
      isLosslessJpegCandidate: boolean;
    }> = [
      {
        label: "JPEG magic",
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
        name: "renamed.bin",
        mime: "",
        expected: "jpeg",
        compressible: false,
        isRasterImage: true,
        isLosslessJpegCandidate: true,
      },
      {
        label: "PNG magic",
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        mime: "application/octet-stream",
        expected: "png",
        compressible: false,
        isRasterImage: true,
        isLosslessJpegCandidate: false,
      },
      {
        label: "WebP magic",
        bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
        expected: "webp",
        compressible: false,
        isRasterImage: true,
        isLosslessJpegCandidate: false,
      },
      {
        label: "GIF87a magic",
        bytes: asciiBytes("GIF87a\x01\x00"),
        expected: "gif",
        compressible: false,
        isRasterImage: true,
        isLosslessJpegCandidate: false,
      },
      {
        label: "GIF89a magic",
        bytes: asciiBytes("GIF89a\x01\x00"),
        expected: "gif",
        compressible: false,
        isRasterImage: true,
        isLosslessJpegCandidate: false,
      },
      {
        label: "HEIC ftyp magic",
        bytes: ftypBytes("heic"),
        name: "IMG_001.HEIC",
        mime: "",
        expected: "heic",
        compressible: false,
        isRasterImage: true,
        isLosslessJpegCandidate: false,
      },
      {
        label: "AVIF ftyp magic",
        bytes: ftypBytes("avif"),
        expected: "heic",
        compressible: false,
        isRasterImage: true,
        isLosslessJpegCandidate: false,
      },
      {
        label: "BMP magic",
        bytes: bmpHeader,
        expected: "bmp",
        compressible: true,
        isRasterImage: true,
        isLosslessJpegCandidate: false,
      },
      {
        label: "PDF magic",
        bytes: asciiBytes("%PDF-1.7\n"),
        expected: "pdf",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "ZIP archive magic",
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
        name: "backup.zip",
        expected: "archive",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "Office OpenXML ZIP disambiguated by extension",
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
        name: "report.docx",
        mime: "",
        expected: "office",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "Office OpenXML ZIP disambiguated by MIME",
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        expected: "office",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "GZIP magic",
        bytes: new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
        expected: "archive",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "7z magic",
        bytes: new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00]),
        expected: "archive",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "RAR magic",
        bytes: asciiBytes("Rar!\x1a\x07\x00"),
        expected: "archive",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "Zstd magic",
        bytes: new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00]),
        expected: "archive",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "XZ magic",
        bytes: new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
        expected: "archive",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "MP3 ID3 magic",
        bytes: asciiBytes("ID3\x04\x00\x00"),
        expected: "audio",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "MP3 frame sync magic",
        bytes: new Uint8Array([0xff, 0xfb, 0x90, 0x00]),
        expected: "audio",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "OGG magic",
        bytes: asciiBytes("OggS\x00\x02"),
        expected: "audio",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "FLAC magic",
        bytes: asciiBytes("fLaC\x00\x00"),
        expected: "audio",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "M4A ftyp magic",
        bytes: ftypBytes("M4A "),
        expected: "audio",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "MP4 ftyp magic",
        bytes: ftypBytes("isom"),
        expected: "video",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "WebM/MKV EBML magic",
        bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f]),
        expected: "video",
        compressible: false,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "WASM magic",
        bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
        expected: "wasm",
        compressible: true,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "SVG direct tag with leading whitespace",
        bytes: asciiBytes("  \n<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
        expected: "svg",
        compressible: true,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
      {
        label: "SVG with UTF-8 BOM and XML prolog",
        bytes: new Uint8Array([
          0xef,
          0xbb,
          0xbf,
          ...asciiBytes("<?xml version=\"1.0\"?>\n<svg viewBox=\"0 0 10 10\"></svg>"),
        ]),
        expected: "svg",
        compressible: true,
        isRasterImage: false,
        isLosslessJpegCandidate: false,
      },
    ];

    for (const tc of cases) {
      const desc = classifyFormat({
        bytes: tc.bytes,
        name: tc.name,
        mime: tc.mime,
      });
      expect(desc.category, tc.label).toBe(tc.expected);
      expect(desc.detectedBy, tc.label).toBe("magic");
      expect(desc.compressible, tc.label).toBe(tc.compressible);
      expect(desc.isRasterImage, tc.label).toBe(tc.isRasterImage);
      expect(desc.isLosslessJpegCandidate, tc.label).toBe(tc.isLosslessJpegCandidate);
    }
  });

  it("enforces strict precedence: magic > MIME > extension > kind > fallback", () => {
    // Spoofed .txt extension & text/plain MIME, but real JPEG magic bytes -> magic wins!
    const spoofed = classifyFormat({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]),
      name: "notes.txt",
      mime: "text/plain",
      kind: "text",
    });
    expect(spoofed.category).toBe("jpeg");
    expect(spoofed.detectedBy).toBe("magic");

    // Plain ASCII starting with "BM" must NOT falsely match BMP magic!
    const asciiBm = classifyFormat({
      bytes: asciiBytes("BMW 3 Series specification notes with text content"),
      name: "cars.txt",
    });
    expect(asciiBm.category).toBe("text");
    expect(asciiBm.detectedBy).toBe("extension");

    // Binary data with embedded NUL starting with '<' must NOT match SVG
    const nulXml = classifyFormat({
      bytes: new Uint8Array([0x3c, 0x00, 0x73, 0x76, 0x67]),
      name: "raw.bin",
    });
    expect(nulXml.category).toBe("binary");
    expect(nulXml.detectedBy).toBe("fallback");

    // Non-SVG XML falls through to MIME/extension
    const plainXml = classifyFormat({
      bytes: asciiBytes("<?xml version=\"1.0\"?><root><item/></root>"),
      name: "feed.xml",
    });
    expect(plainXml.category).toBe("code");
    expect(plainXml.detectedBy).toBe("extension");
  });

  it("classifies cleanly by MIME, extension, PayloadKind, and fallback when magic is absent", () => {
    const mimeCases: Array<[string, FormatCategory]> = [
      ["image/jpeg; charset=binary", "jpeg"],
      ["image/png", "png"],
      ["image/webp", "webp"],
      ["image/gif", "gif"],
      ["image/heif", "heic"],
      ["image/bmp", "bmp"],
      ["image/svg+xml", "svg"],
      ["application/pdf", "pdf"],
      ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "office"],
      ["application/x-7z-compressed", "archive"],
      ["application/wasm", "wasm"],
      ["audio/ogg", "audio"],
      ["video/quicktime", "video"],
      ["application/json", "code"],
      ["text/plain; charset=utf-8", "text"],
    ];
    for (const [mime, expected] of mimeCases) {
      const desc = classifyFormat({ mime });
      expect(desc.category, mime).toBe(expected);
      expect(desc.detectedBy, mime).toBe("mime");
    }

    // Extension fallback when MIME is empty or application/octet-stream
    expect(classifyFormat({ name: "notes.md", mime: "" })).toMatchObject({
      category: "text",
      detectedBy: "extension",
      compressible: true,
    });
    expect(classifyFormat({ name: "app.ts", mime: "application/octet-stream" })).toMatchObject({
      category: "code",
      detectedBy: "extension",
      compressible: true,
    });
    expect(classifyFormat({ name: "icon.svg", mime: "" })).toMatchObject({
      category: "svg",
      detectedBy: "extension",
      compressible: true,
      isRasterImage: false,
    });
    expect(classifyFormat({ name: "archive.7z", mime: "" })).toMatchObject({
      category: "archive",
      detectedBy: "extension",
      compressible: false,
    });

    // PayloadKind fallback
    expect(classifyFormat({ kind: "text" })).toMatchObject({
      category: "text",
      detectedBy: "kind",
      compressible: true,
    });
    expect(classifyFormat({ kind: "bundle" })).toMatchObject({
      category: "archive",
      detectedBy: "kind",
      compressible: false,
    });
    expect(classifyFormat({ kind: "image" })).toMatchObject({
      category: "binary",
      detectedBy: "kind",
      isRasterImage: true,
      compressible: false,
    });

    // Unknown file fallback
    expect(classifyFormat({ kind: "file", name: "noext" })).toMatchObject({
      category: "binary",
      detectedBy: "fallback",
      compressible: true,
      isRasterImage: false,
    });
  });
});
