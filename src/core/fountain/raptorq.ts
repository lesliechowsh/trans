import init, { Decoder, Encoder, initSync, type InitInput } from "raptorq/raptorq.js";
import raptorqWasmUrl from "raptorq/raptorq_bg.wasm?url";

let initialized = false;
let initPromise: Promise<void> | null = null;

function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && Boolean(process.versions?.node);
}

async function readNodeWasmBytes(): Promise<Uint8Array> {
  const fsSpecifier = "node:fs";
  const moduleSpecifier = "node:module";
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (path: string) => Uint8Array;
  };
  const moduleMod = (await import(/* @vite-ignore */ moduleSpecifier)) as {
    createRequire: (url: string) => { resolve: (id: string) => string };
  };
  const requireFn = moduleMod.createRequire(import.meta.url);
  const wasmPath = requireFn.resolve("raptorq/raptorq_bg.wasm");
  return fsMod.readFileSync(wasmPath);
}

async function loadRaptorQ(wasmInput?: InitInput): Promise<void> {
  if (wasmInput !== undefined) {
    await init(wasmInput);
    return;
  }
  if (isNodeRuntime()) {
    const bytes = await readNodeWasmBytes();
    initSync(bytes);
    return;
  }
  await init(raptorqWasmUrl);
}

/**
 * Idempotently initialize the RFC 6330 RaptorQ WASM module.
 *
 * - Browser / Web Worker: streams the single Vite-emitted `raptorq_bg.wasm` asset.
 * - Node / Vitest / Bun: reads `raptorq/raptorq_bg.wasm` from disk and calls `initSync`.
 * - Custom input: callers or tests may pass a `BufferSource` / `Response` / `URL`.
 */
export async function ensureRaptorQ(wasmInput?: InitInput): Promise<void> {
  if (initialized) return;
  if (initPromise) return initPromise;

  initPromise = loadRaptorQ(wasmInput).then(
    () => {
      initialized = true;
    },
    (error: unknown) => {
      initPromise = null;
      throw error;
    },
  );
  return initPromise;
}

/** Returns true once `ensureRaptorQ()` has completed successfully. */
export function isRaptorQReady(): boolean {
  return initialized;
}

/**
 * Synchronous readiness guard for hot-path streaming decoders (`FountainAssembler.ingest`).
 * Call `await ensureRaptorQ()` once during startup/prepare before ingesting packets.
 */
export function assertRaptorQReady(): void {
  if (!initialized) {
    throw new Error("RaptorQ WASM is not initialized; call await ensureRaptorQ() first.");
  }
}

export { Decoder, Encoder };
