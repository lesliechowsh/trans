import { initSync, Decoder, Encoder } from "raptorq/raptorq.js";
import { RAPTORQ_WASM_BASE64 } from "./raptorq-wasm";

let initialized = false;

function decodeBase64(value: string): Uint8Array {
  const binary = globalThis.atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Load the RFC 6330 reference implementation (Rust, compiled to WebAssembly).
 *
 * The wasm is embedded as base64 so the same code works in the browser, in the
 * demodulation worker, and in Node/Vitest without an asset fetch. `initSync`
 * keeps encoder/decoder creation synchronous, which matters because the
 * streaming receiver's `ingest()` contract is synchronous.
 */
export function ensureRaptorQ(): void {
  if (initialized) return;
  initSync(decodeBase64(RAPTORQ_WASM_BASE64));
  initialized = true;
}

export { Decoder, Encoder };
