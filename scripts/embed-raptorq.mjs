// Regenerates src/core/fountain/raptorq-wasm.ts from the installed raptorq
// package. The wasm is embedded as base64 so the same code path works in the
// browser, the demodulation worker and Vitest without an asset fetch.
//
// Usage: bun scripts/embed-raptorq.mjs
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("node_modules/raptorq/package.json", root), "utf8"));
const wasm = readFileSync(new URL("node_modules/raptorq/raptorq_bg.wasm", root));
const base64 = wasm.toString("base64");
const chunked = base64;

const source = `// Generated from raptorq@${pkg.version}/raptorq_bg.wasm (RFC 6330 reference implementation).
// Regenerate with: bun scripts/embed-raptorq.mjs
export const RAPTORQ_WASM_BASE64 =
  "${chunked}";
`;

writeFileSync(new URL("src/core/fountain/raptorq-wasm.ts", root), source);
console.log(`embedded raptorq@${pkg.version}: ${wasm.length} bytes -> ${base64.length} base64 chars`);
