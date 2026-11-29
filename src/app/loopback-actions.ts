import * as engine from "./engine";
import { useAppStore } from "./store";
import type { LoopbackReport } from "./types";

/** Run the in-browser sound self-test and publish the result to the store. */
export async function runSoundLoopback(): Promise<LoopbackReport> {
  const store = useAppStore.getState();
  store.setLoopbackRunning("sound", true);
  try {
    const report = await engine.runLoopback();
    store.setLoopback("sound", report);
    return report;
  } finally {
    useAppStore.getState().setLoopbackRunning("sound", false);
  }
}

/** Run the QR render/decode self-test and publish the result to the store. */
export async function runLightLoopback(): Promise<LoopbackReport> {
  const store = useAppStore.getState();
  store.setLoopbackRunning("light", true);
  try {
    const report = await engine.runLightLoopback();
    store.setLoopback("light", report);
    return report;
  } finally {
    useAppStore.getState().setLoopbackRunning("light", false);
  }
}
