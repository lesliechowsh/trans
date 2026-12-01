/**
 * Typed client for `pipeline.worker.ts` with automatic direct fallback when
 * `Worker` is unavailable (e.g. unit tests / jsdom) or fails to spawn.
 */

import { FountainMessage, ensureRaptorQ } from "../core/fountain";
import {
  DEFAULT_OPTICAL_DENSITY,
  OPTICAL_DENSITIES,
  encodeOpticalText,
} from "../core/optical";
import {
  BundleLimitError,
  DecompressionLimitError,
  EnvelopeError,
  EnvelopeIntegrityError,
  PassphraseRequiredError,
  WrongPassphraseError,
  packPayload,
  unpackPayload,
  type PackInput,
  type PackOptions,
  type PackedPayload,
  type UnpackOptions,
} from "../core/pipeline";
import type { DecodedPayload, OpticalDensityId } from "../core/protocol/types";
import type {
  PipelineWorkerRequest,
  PipelineWorkerResponse,
} from "../workers/pipeline.worker";
import {
  compressImageDirect,
  type CompressImageOptions,
  type CompressImageResult,
} from "./image-compress-core";

interface PendingCall {
  readonly resolve: (response: PipelineWorkerResponse) => void;
  readonly reject: (error: Error) => void;
}

let sharedWorker: Worker | null = null;
let workerFailed = false;
let nextRequestId = 1;
const pendingCalls = new Map<number, PendingCall>();

function reconstructError(errorName: string, message: string): Error {
  switch (errorName) {
    case "WrongPassphraseError":
      return new WrongPassphraseError(message);
    case "PassphraseRequiredError":
      return new PassphraseRequiredError(message);
    case "EnvelopeIntegrityError":
      return new EnvelopeIntegrityError(message);
    case "EnvelopeError":
      return new EnvelopeError(message);
    case "DecompressionLimitError":
      return new DecompressionLimitError(0, 0);
    case "BundleLimitError":
      return new BundleLimitError(message);
    case "RangeError":
      return new RangeError(message);
    case "TypeError":
      return new TypeError(message);
    default: {
      const err = new Error(message);
      err.name = errorName || "Error";
      return err;
    }
  }
}

function rejectAllPending(reason: Error): void {
  const entries = Array.from(pendingCalls.values());
  pendingCalls.clear();
  for (const entry of entries) {
    entry.reject(reason);
  }
}

function getPipelineWorker(): Worker | null {
  if (workerFailed || typeof Worker !== "function") {
    return null;
  }
  if (sharedWorker) {
    return sharedWorker;
  }

  try {
    const worker = new Worker(
      new URL("../workers/pipeline.worker.ts", import.meta.url),
      { type: "module" },
    );

    worker.onmessage = (event: MessageEvent<PipelineWorkerResponse>) => {
      const data = event.data;
      if (!data) return;
      const pending = pendingCalls.get(data.requestId);
      if (!pending) return;
      pendingCalls.delete(data.requestId);
      if (data.type === "error") {
        pending.reject(reconstructError(data.errorName, data.message));
      } else {
        pending.resolve(data);
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      workerFailed = true;
      sharedWorker = null;
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
      rejectAllPending(new Error(event.message || "Pipeline worker failed"));
    };

    sharedWorker = worker;
    return worker;
  } catch {
    workerFailed = true;
    return null;
  }
}

function dispatchWorker(
  buildRequest: (requestId: number) => PipelineWorkerRequest,
): Promise<PipelineWorkerResponse> | null {
  const worker = getPipelineWorker();
  if (!worker) return null;

  const requestId = nextRequestId++;
  const request = buildRequest(requestId);
  return new Promise<PipelineWorkerResponse>((resolve, reject) => {
    pendingCalls.set(requestId, { resolve, reject });
    try {
      worker.postMessage(request);
    } catch (error: unknown) {
      pendingCalls.delete(requestId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function buildOpticalFramesDirect(
  packed: PackedPayload,
  density: OpticalDensityId,
  repeatManifestEvery: number,
): Promise<string[]> {
  const preset = OPTICAL_DENSITIES[density];
  if (packed.bytes.length <= preset.singleFrameMaxBytes) {
    return [encodeOpticalText("single", packed.bytes)];
  }
  await ensureRaptorQ();
  const message = await FountainMessage.fromEnvelope(packed.bytes, {
    mtu: preset.mtu,
    kind: packed.metadata.kind,
    name: packed.metadata.name,
  });
  return message
    .schedule({ repeatManifestEvery })
    .map((pkt) => encodeOpticalText("fountain", pkt));
}

/** Pack a payload in the background pipeline worker (falls back directly when Worker is unavailable). */
export async function packPayloadOffThread(
  input: PackInput,
  options?: PackOptions,
): Promise<PackedPayload> {
  const promise = dispatchWorker((requestId) => ({
    type: "pack",
    requestId,
    input,
    options,
  }));
  if (!promise) {
    return packPayload(input, options);
  }
  const response = await promise;
  if (response.type === "pack-result") {
    return response.packed;
  }
  return packPayload(input, options);
}

/** Unpack and verify a v3 envelope off the main UI thread. */
export async function unpackPayloadOffThread(
  bytes: Uint8Array,
  options?: UnpackOptions,
): Promise<DecodedPayload> {
  const promise = dispatchWorker((requestId) => ({
    type: "unpack",
    requestId,
    bytes,
    options,
  }));
  if (!promise) {
    return unpackPayload(bytes, options);
  }
  const response = await promise;
  if (response.type === "unpack-result") {
    return response.decoded;
  }
  return unpackPayload(bytes, options);
}

/** Encode a packed envelope into SD2 single/fountain Base45 optical frames off the main UI thread. */
export async function buildOpticalFramesOffThread(
  packed: PackedPayload,
  density: OpticalDensityId = DEFAULT_OPTICAL_DENSITY,
  repeatManifestEvery = 6,
): Promise<string[]> {
  const promise = dispatchWorker((requestId) => ({
    type: "build-optical-frames",
    requestId,
    bytes: packed.bytes,
    density,
    kind: packed.metadata.kind,
    name: packed.metadata.name,
    repeatManifestEvery,
  }));
  if (!promise) {
    return buildOpticalFramesDirect(packed, density, repeatManifestEvery);
  }
  const response = await promise;
  if (response.type === "optical-frames-result") {
    return response.frames;
  }
  return buildOpticalFramesDirect(packed, density, repeatManifestEvery);
}

/**
 * Compress an image in `pipeline.worker.ts` (`OffscreenCanvas` + `createImageBitmap`),
 * falling back seamlessly to main-thread `compressImageDirect` when Worker or
 * `OffscreenCanvas` 2D is unavailable.
 */
export async function compressImageOffThread(
  file: File | Blob,
  name?: string,
  options?: CompressImageOptions,
): Promise<CompressImageResult> {
  const resolvedName =
    name ??
    ("name" in file && typeof file.name === "string" && file.name.length > 0
      ? file.name
      : undefined);

  const promise = dispatchWorker((requestId) => ({
    type: "compress-image",
    requestId,
    blob: file,
    name: resolvedName,
    options,
  }));
  if (!promise) {
    return compressImageDirect(file, resolvedName, options);
  }
  try {
    const response = await promise;
    if (response.type === "compress-image-result") {
      return response.result;
    }
    if (response.type === "compress-image-unsupported") {
      return compressImageDirect(file, resolvedName, options);
    }
  } catch {
    return compressImageDirect(file, resolvedName, options);
  }
  return compressImageDirect(file, resolvedName, options);
}

/** Terminate the shared pipeline worker (useful for cleanup / unit tests). */
export function disposePipelineWorker(): void {
  if (sharedWorker) {
    try {
      sharedWorker.terminate();
    } catch {
      /* ignore */
    }
    sharedWorker = null;
  }
  workerFailed = false;
  rejectAllPending(new Error("Pipeline worker disposed"));
}
