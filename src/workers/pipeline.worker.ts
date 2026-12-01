/**
 * Dedicated off-main-thread ESM Web Worker for heavy payload & media work:
 *  - `packPayload` (ZIP bundle, fflate deflate, SHA-256, AES-256-GCM, SD3 envelope)
 *  - `unpackPayload` (AES-256-GCM decrypt, safe inflate, SHA-256 verify, ZIP extract)
 *  - `build-optical-frames` (RaptorQ fountain encoding + schedule + RFC 9285 Base45)
 *  - `compress-image` (`createImageBitmap` + `OffscreenCanvas.convertToBlob`)
 *
 * Keeps the main UI thread smooth at 60 fps even on multi-megabyte files/photos.
 */

import { FountainMessage, ensureRaptorQ } from "../core/fountain";
import { OPTICAL_DENSITIES, encodeOpticalText } from "../core/optical";
import {
  packPayload,
  unpackPayload,
  type PackInput,
  type PackOptions,
  type PackedPayload,
  type UnpackOptions,
} from "../core/pipeline";
import type { DecodedPayload, OpticalDensityId, PayloadKind } from "../core/protocol/types";
import {
  canUseOffscreenImageCompress,
  compressImageDirect,
  type CompressImageOptions,
  type CompressImageResult,
} from "../optical/image-compress-core";

export type PipelineWorkerRequest =
  | {
      readonly type: "pack";
      readonly requestId: number;
      readonly input: PackInput;
      readonly options?: PackOptions;
    }
  | {
      readonly type: "unpack";
      readonly requestId: number;
      readonly bytes: Uint8Array;
      readonly options?: UnpackOptions;
    }
  | {
      readonly type: "build-optical-frames";
      readonly requestId: number;
      readonly bytes: Uint8Array;
      readonly density: OpticalDensityId;
      readonly kind: PayloadKind;
      readonly name?: string;
      readonly repeatManifestEvery?: number;
    }
  | {
      readonly type: "compress-image";
      readonly requestId: number;
      readonly blob: Blob;
      readonly name?: string;
      readonly options?: CompressImageOptions;
    };

export type PipelineWorkerResponse =
  | {
      readonly type: "pack-result";
      readonly requestId: number;
      readonly packed: PackedPayload;
    }
  | {
      readonly type: "unpack-result";
      readonly requestId: number;
      readonly decoded: DecodedPayload;
    }
  | {
      readonly type: "optical-frames-result";
      readonly requestId: number;
      readonly frames: string[];
    }
  | {
      readonly type: "compress-image-result";
      readonly requestId: number;
      readonly result: CompressImageResult;
    }
  | {
      readonly type: "compress-image-unsupported";
      readonly requestId: number;
    }
  | {
      readonly type: "error";
      readonly requestId: number;
      readonly errorName: string;
      readonly message: string;
    };

interface WorkerScope {
  onmessage: ((event: MessageEvent<PipelineWorkerRequest>) => void) | null;
  postMessage(message: PipelineWorkerResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

function collectUniqueBuffers(arrays: ReadonlyArray<Uint8Array>): Transferable[] {
  const seen = new Set<ArrayBufferLike>();
  const transfer: Transferable[] = [];
  for (const arr of arrays) {
    if (
      arr.byteOffset === 0 &&
      arr.byteLength === arr.buffer.byteLength &&
      arr.buffer instanceof ArrayBuffer &&
      !seen.has(arr.buffer)
    ) {
      seen.add(arr.buffer);
      transfer.push(arr.buffer);
    }
  }
  return transfer;
}

async function handleRequest(message: PipelineWorkerRequest): Promise<void> {
  const { requestId } = message;

  try {
    if (message.type === "pack") {
      const packed = await packPayload(message.input, message.options);
      scope.postMessage(
        { type: "pack-result", requestId, packed },
        collectUniqueBuffers([packed.bytes]),
      );
      return;
    }

    if (message.type === "unpack") {
      const decoded = await unpackPayload(message.bytes, message.options);
      const buffers: Uint8Array[] = [decoded.data];
      if (decoded.files) {
        for (const file of decoded.files) {
          buffers.push(file.data);
        }
      }
      scope.postMessage(
        { type: "unpack-result", requestId, decoded },
        collectUniqueBuffers(buffers),
      );
      return;
    }

    if (message.type === "build-optical-frames") {
      const preset = OPTICAL_DENSITIES[message.density];
      if (message.bytes.length <= preset.singleFrameMaxBytes) {
        scope.postMessage({
          type: "optical-frames-result",
          requestId,
          frames: [encodeOpticalText("single", message.bytes)],
        });
        return;
      }

      await ensureRaptorQ();
      const fountain = await FountainMessage.fromEnvelope(message.bytes, {
        mtu: preset.mtu,
        kind: message.kind,
        name: message.name,
      });
      const frames = fountain
        .schedule({ repeatManifestEvery: message.repeatManifestEvery ?? 6 })
        .map((pkt) => encodeOpticalText("fountain", pkt));
      scope.postMessage({
        type: "optical-frames-result",
        requestId,
        frames,
      });
      return;
    }

    if (message.type === "compress-image") {
      if (!canUseOffscreenImageCompress()) {
        scope.postMessage({ type: "compress-image-unsupported", requestId });
        return;
      }
      const result = await compressImageDirect(message.blob, message.name, message.options);
      scope.postMessage(
        { type: "compress-image-result", requestId, result },
        collectUniqueBuffers([result.data]),
      );
    }
  } catch (error: unknown) {
    const errorName = error instanceof Error ? error.name : "Error";
    const messageText = error instanceof Error ? error.message : String(error);
    scope.postMessage({
      type: "error",
      requestId,
      errorName,
      message: messageText,
    });
  }
}

scope.onmessage = (event: MessageEvent<PipelineWorkerRequest>) => {
  const message = event.data;
  if (!message) return;
  void handleRequest(message);
};
