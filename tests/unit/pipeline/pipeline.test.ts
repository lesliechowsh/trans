import { readFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "fflate";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  DecompressionLimitError,
  EnvelopeIntegrityError,
  PassphraseRequiredError,
  WrongPassphraseError,
  compressBrotli,
  detectTextSubkind,
  encodeEnvelope,
  inspectEnvelope,
  packPayload,
  setWasmCodecLoadersForTests,
  unpackPayload,
} from "../../../src/core/pipeline";
import { sha256Bytes, sha256Hex } from "../../../src/core/protocol";

const SAMPLE_JPEG_BYTES = new Uint8Array(
  readFileSync(path.resolve(import.meta.dirname, "fixtures/sample.jpg")),
);

describe("pipeline/index (packPayload & unpackPayload)", () => {
  afterEach(() => {
    setWasmCodecLoadersForTests();
  });

  it("round-trips text, image, file, and multi-file bundle payloads", async () => {
    // 1. Compressible text uses Brotli WASM by default
    const text = "SonicDrop clipboard sync test! ".repeat(25);
    const packedText = await packPayload({ kind: "text", text, createdAt: 100 });
    expect(packedText.metadata.compression).toBe("brotli");
    expect(packedText.metadata.encrypted).toBe(false);
    expect(packedText.bytes.length).toBeLessThan(packedText.metadata.originalBytes);

    const unpackedText = await unpackPayload(packedText.bytes);
    expect(unpackedText.metadata.kind).toBe("text");
    expect(unpackedText.text).toBe(text);
    expect(unpackedText.sha256).toBe(packedText.sha256);

    // 1b. Legacy deflate SD3 envelope remains 100% backwards-compatible
    const legacyRaw = new TextEncoder().encode("Legacy deflate compatibility check! ".repeat(10));
    const legacyDeflate = encodeEnvelope({
      kind: "text",
      compression: "deflate",
      encrypted: false,
      header: { m: "text/plain", o: legacyRaw.length, t: 101 },
      body: deflateSync(legacyRaw, { level: 6 }),
      sha256: sha256Bytes(legacyRaw),
    });
    const unpackedLegacy = await unpackPayload(legacyDeflate);
    expect(unpackedLegacy.metadata.compression).toBe("deflate");
    expect(unpackedLegacy.data).toEqual(legacyRaw);

    // 1c. Real JPEG photo uses 100% bit-exact lossless jxl-jpeg and restores identical SHA-256
    const packedRealJpeg = await packPayload({
      kind: "image",
      data: SAMPLE_JPEG_BYTES,
      name: "photo.jpg",
      mime: "image/jpeg",
    });
    expect(packedRealJpeg.metadata.compression).toBe("jxl-jpeg");
    expect(packedRealJpeg.bytes.length).toBeLessThan(SAMPLE_JPEG_BYTES.length);
    const unpackedRealJpeg = await unpackPayload(packedRealJpeg.bytes);
    expect(unpackedRealJpeg.metadata.compression).toBe("jxl-jpeg");
    expect(unpackedRealJpeg.data).toEqual(SAMPLE_JPEG_BYTES);
    expect(unpackedRealJpeg.sha256).toBe(sha256Hex(SAMPLE_JPEG_BYTES));

    // 2. Uncompressed text option
    const plainText = await packPayload(
      { kind: "text", text: "short", name: "clip.txt" },
      { compress: false },
    );
    expect(plainText.metadata.compression).toBe("none");
    expect(plainText.metadata.name).toBe("clip.txt");
    expect((await unpackPayload(plainText.bytes)).text).toBe("short");

    // 3. Incompressible JPEG image
    const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
    const packedImg = await packPayload({
      kind: "image",
      data: imgBytes,
      name: "../camera/shot.jpg",
      mime: "image/jpeg",
    });
    expect(packedImg.metadata.compression).toBe("none");
    expect(packedImg.metadata.name).toBe("camera/shot.jpg");
    const unpackedImg = await unpackPayload(packedImg.bytes);
    expect(unpackedImg.data).toEqual(imgBytes);
    expect(unpackedImg.text).toBeUndefined();

    // 4. Binary file
    const fileData = new TextEncoder().encode('{"hello":"world"}'.repeat(20));
    const packedFile = await packPayload({
      kind: "file",
      data: fileData,
      name: "config.json",
      mime: "application/json",
    });
    const unpackedFile = await unpackPayload(packedFile.bytes);
    expect(unpackedFile.metadata.kind).toBe("file");
    expect(unpackedFile.metadata.name).toBe("config.json");
    expect(unpackedFile.data).toEqual(fileData);

    // 5. Multi-file bundle
    const packedBundle = await packPayload({
      kind: "bundle",
      files: [
        { name: "a.txt", data: new TextEncoder().encode("alpha") },
        { name: "../../b.json", data: new TextEncoder().encode('{"b":2}') },
      ],
    });
    expect(packedBundle.metadata.kind).toBe("bundle");
    expect(packedBundle.metadata.fileCount).toBe(2);
    expect(packedBundle.metadata.mime).toBe("application/zip");

    const unpackedBundle = await unpackPayload(packedBundle.bytes);
    expect(unpackedBundle.files).toHaveLength(2);
    expect(unpackedBundle.files!.map((f) => f.name)).toEqual(["a.txt", "b.json"]);
  });

  it("supports passphrase E2E encryption with needsPassphrase inspection and typed errors", async () => {
    const secret = "2FA recovery codes: 1111-2222-3333";
    const packed = await packPayload(
      { kind: "text", text: secret },
      { passphrase: "my-strong-passphrase" },
    );

    const inspection = inspectEnvelope(packed.bytes);
    expect(inspection.needsPassphrase).toBe(true);
    expect(inspection.metadata.encrypted).toBe(true);

    await expect(unpackPayload(packed.bytes)).rejects.toBeInstanceOf(PassphraseRequiredError);
    await expect(
      unpackPayload(packed.bytes, { passphrase: "wrong-passphrase" }),
    ).rejects.toBeInstanceOf(WrongPassphraseError);

    const decoded = await unpackPayload(packed.bytes, { passphrase: "my-strong-passphrase" });
    expect(decoded.text).toBe(secret);
    expect(decoded.metadata.encrypted).toBe(true);
    expect(decoded.sha256).toBe(packed.sha256);
  });

  it("rejects SHA-256 mismatch, length mismatch, deflate bombs, and bad timestamps", async () => {
    const packed = await packPayload({ kind: "text", text: "integrity test" }, { compress: false });

    // Flip trailing SHA-256 byte.
    const badHash = packed.bytes.slice();
    badHash[badHash.length - 1]! ^= 0xff;
    await expect(unpackPayload(badHash)).rejects.toBeInstanceOf(EnvelopeIntegrityError);

    // Declared original length disagrees with actual decoded bytes.
    const raw = new Uint8Array([1, 2, 3]);
    const wrongLen = encodeEnvelope({
      kind: "file",
      compression: "none",
      encrypted: false,
      header: { n: "x.bin", o: 99, t: 1 },
      body: raw,
      sha256: sha256Bytes(raw),
    });
    await expect(unpackPayload(wrongLen)).rejects.toBeInstanceOf(EnvelopeIntegrityError);

    // Deflate bomb hidden in an SD3 envelope.
    const bomb = deflateSync(new Uint8Array(256 * 1024), { level: 9 });
    const bombEnv = encodeEnvelope({
      kind: "file",
      compression: "deflate",
      encrypted: false,
      header: { n: "bomb.bin", o: 256 * 1024, t: 1 },
      body: bomb,
      sha256: new Uint8Array(32),
    });
    await expect(unpackPayload(bombEnv, { maxDecompressedBytes: 4096 })).rejects.toBeInstanceOf(
      DecompressionLimitError,
    );

    // Brotli bomb hidden in an SD3 envelope.
    const brotliBomb = await compressBrotli(new Uint8Array(256 * 1024));
    const brotliBombEnv = encodeEnvelope({
      kind: "file",
      compression: "brotli",
      encrypted: false,
      header: { n: "brotli-bomb.bin", o: 256 * 1024, t: 1 },
      body: brotliBomb,
      sha256: new Uint8Array(32),
    });
    await expect(
      unpackPayload(brotliBombEnv, { maxDecompressedBytes: 4096 }),
    ).rejects.toBeInstanceOf(DecompressionLimitError);

    // Fallback to deflate when Brotli WASM fails to load.
    setWasmCodecLoadersForTests({
      brotli: async () => {
        throw new Error("brotli unavailable");
      },
    });
    const fallbackPacked = await packPayload({
      kind: "text",
      text: "Fallback to fflate deflate cleanly! ".repeat(20),
    });
    expect(fallbackPacked.metadata.compression).toBe("deflate");
    expect((await unpackPayload(fallbackPacked.bytes)).text).toBe(
      "Fallback to fflate deflate cleanly! ".repeat(20),
    );
    setWasmCodecLoadersForTests();

    // Invalid createdAt.
    await expect(packPayload({ kind: "text", text: "hi", createdAt: -10 })).rejects.toThrow(
      RangeError,
    );
  });

  it("detectTextSubkind classifies url, otp, json, code, and plain text", () => {
    expect(detectTextSubkind("https://example.com/path?a=1")).toBe("url");
    expect(detectTextSubkind("  http://localhost:5173/share  ")).toBe("url");
    expect(detectTextSubkind("http://[invalid")).toBe("text");

    expect(detectTextSubkind("123456")).toBe("otp");
    expect(detectTextSubkind("482-910")).toBe("otp");
    expect(detectTextSubkind("849 201")).toBe("otp");
    expect(detectTextSubkind("4829")).toBe("otp");

    expect(detectTextSubkind('{"token": "abc", "ok": true}')).toBe("json");
    expect(detectTextSubkind("[1, 2, 3]")).toBe("json");
    expect(detectTextSubkind("{not valid json}")).toBe("text");

    expect(detectTextSubkind("```ts\nconst x = 1;\n```")).toBe("code");
    expect(detectTextSubkind("#!/usr/bin/env bash\necho hi")).toBe("code");
    expect(detectTextSubkind("export const add = (a: number, b: number) => a + b;")).toBe("code");
    expect(detectTextSubkind("function greet() { return 'hi'; }")).toBe("code");

    expect(detectTextSubkind("")).toBe("text");
    expect(detectTextSubkind("   ")).toBe("text");
    expect(detectTextSubkind("Meet me at 5pm for coffee.")).toBe("text");
  });

  it("property: packPayload + unpackPayload round-trips arbitrary UTF-8 strings", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 600 }), async (text) => {
        const packed = await packPayload({ kind: "text", text });
        const unpacked = await unpackPayload(packed.bytes);
        expect(unpacked.text).toBe(text);
        expect(unpacked.sha256).toBe(packed.sha256);
      }),
      { numRuns: 30 },
    );
  });
});
