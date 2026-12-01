import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import {
  OPTICAL_DENSITIES,
  decodeOpticalText,
  encodeOpticalText,
  generateQrMatrix,
  renderQrMatrixToRgba,
} from "../../../src/core/optical";
import type { OpticalDensityId } from "../../../src/core/protocol/types";

function patternBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

describe("QR matrix generator & RGBA rasterizer", () => {
  it("generates consistent flat modules and quiet-zone border", () => {
    const matrix = generateQrMatrix("SD2F:BB8");
    expect(matrix.version).toBeGreaterThanOrEqual(1);
    expect(matrix.modules.length).toBe(matrix.size * matrix.size);
    expect(matrix.data.length).toBe(matrix.size);

    for (let y = 0; y < matrix.size; y++) {
      for (let x = 0; x < matrix.size; x++) {
        expect(matrix.modules[y * matrix.size + x]).toBe(matrix.data[y]![x] ? 1 : 0);
      }
    }

    // Default 4-module white quiet zone on all four edges
    for (let i = 0; i < matrix.size; i++) {
      expect(matrix.modules[i]).toBe(0);
      expect(matrix.modules[(matrix.size - 1) * matrix.size + i]).toBe(0);
      expect(matrix.modules[i * matrix.size]).toBe(0);
      expect(matrix.modules[i * matrix.size + (matrix.size - 1)]).toBe(0);
    }

    const rgba = renderQrMatrixToRgba(matrix);
    expect(rgba.width).toBe(matrix.size * 4);
    expect(rgba.height).toBe(matrix.size * 4);
    expect(rgba.data.length).toBe(rgba.width * rgba.height * 4);
    // Top-left corner pixel is quiet-zone white (#FFFFFFFF)
    expect(Array.from(rgba.data.subarray(0, 4))).toEqual([255, 255, 255, 255]);
  });

  it("validates text, border, and scale bounds", () => {
    expect(() => generateQrMatrix("")).toThrow(RangeError);
    expect(() => generateQrMatrix(123 as unknown as string)).toThrow(RangeError);
    expect(() => generateQrMatrix("SD2F:BB8", { border: -1 })).toThrow(RangeError);
    expect(() => generateQrMatrix("SD2F:BB8", { border: 17 })).toThrow(RangeError);
    expect(() => generateQrMatrix("SD2F:BB8", { border: 1.5 })).toThrow(RangeError);

    const matrix = generateQrMatrix("SD2F:BB8", { ecc: "M", border: 2 });
    expect(() => renderQrMatrixToRgba(matrix, 0)).toThrow(RangeError);
    expect(() => renderQrMatrixToRgba(matrix, 33)).toThrow(RangeError);
    expect(() => renderQrMatrixToRgba(matrix, 2.5)).toThrow(RangeError);
  });

  it("achieves a strictly lower QR version with Base45 Alphanumeric mode vs Base64url Byte mode", () => {
    const payload = patternBytes(640, 101);
    const b45Qr = generateQrMatrix(encodeOpticalText("fountain", payload), { ecc: "L", border: 4 });
    const b64Text = "SD1." + Buffer.from(payload).toString("base64url");
    const b64Qr = generateQrMatrix(b64Text, { ecc: "L", border: 4 });

    expect(b45Qr.version).toBeLessThan(b64Qr.version);
    expect(b45Qr.size).toBeLessThan(b64Qr.size);
  });
});

describe("End-to-end optical pixel round-trip (uqr -> RGBA -> zxing-wasm/reader)", () => {
  beforeAll(async () => {
    const wasmPath = resolve(
      process.cwd(),
      "node_modules/zxing-wasm/dist/reader/zxing_reader.wasm",
    );
    const raw = readFileSync(wasmPath);
    const wasmBinary = new Uint8Array(raw).buffer;
    await prepareZXingModule({
      overrides: { wasmBinary },
      fireImmediately: true,
    });
  });

  const densities: OpticalDensityId[] = ["robust", "balanced", "turbo"];

  for (const densityId of densities) {
    const preset = OPTICAL_DENSITIES[densityId];

    it(`roundtrips ${densityId} (${preset.mtu} B) in fountain mode with valid corner quad`, async () => {
      const payload = patternBytes(preset.mtu, preset.mtu + 7);
      const encodedText = encodeOpticalText("fountain", payload);
      const matrix = generateQrMatrix(encodedText, { ecc: preset.ecc, border: preset.border });
      const scale = 4;
      const rgba = renderQrMatrixToRgba(matrix, scale);

      const results = await readBarcodes(
        {
          data: rgba.data,
          width: rgba.width,
          height: rgba.height,
          colorSpace: "srgb",
        } as ImageData,
        {
          formats: ["QRCode"],
          maxNumberOfSymbols: 1,
          tryHarder: false,
          tryRotate: false,
          tryInvert: false,
        },
      );

      expect(results).toHaveLength(1);
      const hit = results[0]!;
      expect(hit.isValid).toBe(true);
      expect(hit.format).toBe("QRCode");
      expect(hit.text).toBe(encodedText);

      const decoded = decodeOpticalText(hit.text);
      expect(decoded).toEqual({ kind: "fountain", payload });

      // Verify quad geometry is well-formed within rendered bounds
      const { topLeft, topRight, bottomLeft, bottomRight } = hit.position;
      expect(topLeft.x).toBeGreaterThanOrEqual(0);
      expect(topLeft.y).toBeGreaterThanOrEqual(0);
      expect(topRight.x).toBeGreaterThan(topLeft.x);
      expect(bottomLeft.y).toBeGreaterThan(topLeft.y);
      expect(bottomRight.x).toBeLessThanOrEqual(rgba.width);
      expect(bottomRight.y).toBeLessThanOrEqual(rgba.height);
    });

    it(`roundtrips ${densityId} (${preset.singleFrameMaxBytes} B) in single-frame static mode`, async () => {
      const payload = patternBytes(preset.singleFrameMaxBytes, preset.singleFrameMaxBytes + 19);
      const encodedText = encodeOpticalText("single", payload);
      const matrix = generateQrMatrix(encodedText, { ecc: preset.ecc, border: preset.border });
      const rgba = renderQrMatrixToRgba(matrix, 4);

      const results = await readBarcodes(
        {
          data: rgba.data,
          width: rgba.width,
          height: rgba.height,
          colorSpace: "srgb",
        } as ImageData,
        {
          formats: ["QRCode"],
          maxNumberOfSymbols: 1,
          tryHarder: false,
          tryRotate: false,
          tryInvert: false,
        },
      );

      expect(results).toHaveLength(1);
      expect(results[0]!.isValid).toBe(true);
      const decoded = decodeOpticalText(results[0]!.text);
      expect(decoded).toEqual({ kind: "single", payload });
    });
  }
});
