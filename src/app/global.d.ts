/// <reference types="vite-plugin-pwa/client" />
import type { LoopbackReport } from "./types";

declare global {
  interface Window {
    __sonicdrop?: {
      runAcousticLoopback(): Promise<LoopbackReport>;
      runOpticalLoopback(): Promise<LoopbackReport>;
      getState(): unknown;
    };
  }
}

export {};
