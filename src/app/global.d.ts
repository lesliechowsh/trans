/// <reference types="vite-plugin-pwa/client" />
import type { LoopbackReport } from "./types";

declare global {
  interface Window {
    __sonicdrop?: {
      runLoopback(): Promise<LoopbackReport>;
      runLightLoopback(): Promise<LoopbackReport>;
      getState(): unknown;
    };
  }
}

export {};
