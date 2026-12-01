import type { GGWaveModule } from "@vpalmisano/ggwave";

type GGWaveFactory = () => Promise<GGWaveModule>;

let modulePromise: Promise<GGWaveModule> | null = null;

function resolveFactory(imported: unknown): GGWaveFactory {
  if (typeof imported === "function") {
    return imported as GGWaveFactory;
  }
  if (typeof imported === "object" && imported !== null && "default" in imported) {
    const inner = (imported as { default: unknown }).default;
    if (typeof inner === "function") {
      return inner as GGWaveFactory;
    }
    if (typeof inner === "object" && inner !== null && "default" in inner) {
      const nested = (inner as { default: unknown }).default;
      if (typeof nested === "function") {
        return nested as GGWaveFactory;
      }
    }
  }
  throw new Error("无法加载 @vpalmisano/ggwave WASM 模块。");
}

/**
 * Memoized loader for `@vpalmisano/ggwave` (C++ ggwave 0.4.3 Emscripten WASM).
 * Always silences Emscripten stderr logging on first load.
 */
export function loadGGWave(): Promise<GGWaveModule> {
  if (!modulePromise) {
    modulePromise = import("@vpalmisano/ggwave")
      .then((imported) => resolveFactory(imported)())
      .then((mod) => {
        mod.disableLog();
        return mod;
      })
      .catch((error: unknown) => {
        modulePromise = null;
        throw error;
      });
  }
  return modulePromise;
}

/** Reset memoized loader (primarily for tests injecting mock modules). */
export function resetGGWaveLoader(): void {
  modulePromise = null;
}
