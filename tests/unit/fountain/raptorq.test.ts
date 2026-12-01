import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const requireFn = createRequire(import.meta.url);
const wasmPath = requireFn.resolve("raptorq/raptorq_bg.wasm");

describe("fountain/raptorq WASM loader", () => {
  it("guards readiness before init, deduplicates concurrent init, and stays idempotent", async () => {
    vi.resetModules();
    const mod = await import("../../../src/core/fountain/raptorq");

    expect(mod.isRaptorQReady()).toBe(false);
    expect(() => mod.assertRaptorQReady()).toThrow("RaptorQ WASM is not initialized");

    await Promise.all([mod.ensureRaptorQ(), mod.ensureRaptorQ()]);
    expect(mod.isRaptorQReady()).toBe(true);
    expect(() => mod.assertRaptorQReady()).not.toThrow();

    // Subsequent calls hit the fast already-initialized early return.
    await mod.ensureRaptorQ();
    expect(mod.isRaptorQReady()).toBe(true);
  });

  it("supports explicit BufferSource input via async init() and recovers from failed init", async () => {
    vi.resetModules();
    const mod = await import("../../../src/core/fountain/raptorq");

    // Failed init must reset initPromise so a subsequent valid call succeeds.
    await expect(mod.ensureRaptorQ(new Uint8Array([0, 1, 2, 3]))).rejects.toThrow();
    expect(mod.isRaptorQReady()).toBe(false);

    const wasmBytes = readFileSync(wasmPath);
    await mod.ensureRaptorQ(wasmBytes);
    expect(mod.isRaptorQReady()).toBe(true);
    expect(() => mod.assertRaptorQReady()).not.toThrow();
  });
});
