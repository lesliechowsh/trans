/**
 * Synchronous QR matrix generation (`uqr`) and pure RGBA pixel rasterization.
 *
 * Pure TypeScript — zero DOM dependencies. The RGBA rasterizer enables full
 * `uqr -> RGBA -> zxing-wasm/reader` round-trip verification in Node/Bun tests
 * as well as OffscreenCanvas / Worker rendering without HTMLCanvasElement.
 */

import { encode as uqrEncode } from "uqr";
import type { QrEccLevel } from "./presets";

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  /** Row-major flat module grid (`size * size`): `1` = dark, `0` = light. */
  readonly modules: Uint8Array;
  /** 2D boolean grid (`true` = dark, `false` = light), including quiet-zone border. */
  readonly data: readonly (readonly boolean[])[];
}

export interface QrEncodeOptions {
  readonly ecc?: QrEccLevel;
  readonly border?: number;
}

export interface RgbaImageBuffer {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

const MAX_BORDER_MODULES = 16;
const MAX_PIXEL_SCALE = 32;

/** Generate a QR matrix synchronously via `uqr`. */
export function generateQrMatrix(text: string, options: QrEncodeOptions = {}): QrMatrix {
  if (typeof text !== "string" || text.length === 0) {
    throw new RangeError("QR text must be a non-empty string");
  }
  const ecc = options.ecc ?? "L";
  const border = options.border ?? 4;
  if (!Number.isInteger(border) || border < 0 || border > MAX_BORDER_MODULES) {
    throw new RangeError(`QR border must be an integer in [0, ${MAX_BORDER_MODULES}]`);
  }

  const encoded = uqrEncode(text, { ecc, border });
  const size = encoded.size;
  const modules = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    const row = encoded.data[y]!;
    const rowOffset = y * size;
    for (let x = 0; x < size; x++) {
      modules[rowOffset + x] = row[x] ? 1 : 0;
    }
  }

  return {
    version: encoded.version,
    size,
    modules,
    data: encoded.data,
  };
}

/**
 * Render a `QrMatrix` into a pure black-on-white RGBA pixel buffer (`#000000`
 * modules on `#FFFFFF` background) at an exact integer pixel scale.
 */
export function renderQrMatrixToRgba(matrix: QrMatrix, scale = 4): RgbaImageBuffer {
  if (!Number.isInteger(scale) || scale < 1 || scale > MAX_PIXEL_SCALE) {
    throw new RangeError(`QR pixel scale must be an integer in [1, ${MAX_PIXEL_SCALE}]`);
  }

  const width = matrix.size * scale;
  const height = width;
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);

  const { size, modules } = matrix;
  for (let my = 0; my < size; my++) {
    const rowOffset = my * size;
    const pyStart = my * scale;
    for (let mx = 0; mx < size; mx++) {
      if (modules[rowOffset + mx] !== 1) continue;
      const pxStart = mx * scale;
      for (let dy = 0; dy < scale; dy++) {
        let idx = ((pyStart + dy) * width + pxStart) * 4;
        for (let dx = 0; dx < scale; dx++) {
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
          // alpha is already 255
          idx += 4;
        }
      }
    }
  }

  return { width, height, data };
}
