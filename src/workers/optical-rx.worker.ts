/**
 * Dedicated ESM Web Worker for QR decoding via `zxing-wasm/reader`.
 *
 * Self-hosts `zxing_reader.wasm` using Vite `?url` asset import and overrides
 * `locateFile` so the PWA works 100% offline with zero CDN requests.
 */

import { prepareZXingModule, readBarcodes, type ReaderOptions } from "zxing-wasm/reader";
import readerWasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
import type {
  OpticalRxWorkerRequest,
  OpticalRxWorkerResponse,
  QuadPosition,
} from "../optical/types";

interface WorkerScope {
  onmessage: ((event: MessageEvent<OpticalRxWorkerRequest>) => void) | null;
  postMessage(message: OpticalRxWorkerResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

let readyPromise: Promise<unknown> | null = null;

function ensureZXingReady(): Promise<unknown> {
  if (!readyPromise) {
    readyPromise = Promise.resolve(
      prepareZXingModule({
        overrides: {
          locateFile: (path: string, prefix: string) =>
            path.endsWith(".wasm") ? readerWasmUrl : prefix + path,
        },
        fireImmediately: true,
      }),
    );
  }
  return readyPromise;
}

function toImageData(buffer: ArrayBuffer, width: number, height: number): ImageData {
  const pixels = new Uint8ClampedArray(buffer);
  if (typeof ImageData === "function") {
    return new ImageData(pixels, width, height);
  }
  return { data: pixels, width, height, colorSpace: "srgb" } as ImageData;
}

scope.onmessage = (event: MessageEvent<OpticalRxWorkerRequest>) => {
  const message = event.data;
  if (!message) return;

  if (message.type === "warmup") {
    void ensureZXingReady()
      .then(() => {
        scope.postMessage({ type: "ready" });
      })
      .catch((error: unknown) => {
        scope.postMessage({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return;
  }

  if (message.type === "decode") {
    const startedAt = performance.now();
    const options: ReaderOptions = {
      formats: ["QRCode"],
      maxNumberOfSymbols: 1,
      tryHarder: Boolean(message.tryHarder),
      tryRotate: false,
      tryInvert: false,
    };

    void ensureZXingReady()
      .then(() => readBarcodes(toImageData(message.buffer, message.width, message.height), options))
      .then((results) => {
        const decodeMs = performance.now() - startedAt;
        const hit = results.find((item) => item.isValid && item.text.length > 0);
        if (!hit) {
          scope.postMessage({
            type: "result",
            id: message.id,
            text: null,
            position: null,
            decodeMs,
          });
          return;
        }
        const pos = hit.position;
        const position: QuadPosition = {
          topLeft: { x: pos.topLeft.x, y: pos.topLeft.y },
          topRight: { x: pos.topRight.x, y: pos.topRight.y },
          bottomLeft: { x: pos.bottomLeft.x, y: pos.bottomLeft.y },
          bottomRight: { x: pos.bottomRight.x, y: pos.bottomRight.y },
        };
        scope.postMessage({
          type: "result",
          id: message.id,
          text: hit.text,
          position,
          decodeMs,
        });
      })
      .catch((error: unknown) => {
        scope.postMessage({
          type: "error",
          id: message.id,
          message: error instanceof Error ? error.message : String(error),
        });
      });
  }
};
