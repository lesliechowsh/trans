/// <reference types="vite-plugin-pwa/client" />
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import "./styles.css";
import App from "./app/App";
import { useAppStore } from "./app/store";

const OFFLINE_TOAST_KEY = "sonicdrop:offline-ready-shown:v1";

if (import.meta.env.PROD && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  registerSW({
    immediate: true,
    onOfflineReady() {
      try {
        if (localStorage.getItem(OFFLINE_TOAST_KEY) === "1") return;
        localStorage.setItem(OFFLINE_TOAST_KEY, "1");
      } catch {
        /* private mode */
      }
      useAppStore.getState().pushToast("离线模式已就绪，断网也能正常使用", "success");
    },
    onNeedRefresh() {
      useAppStore.getState().pushToast("发现新版本，刷新页面即可更新", "info");
    },
    onRegisteredSW(_swUrl, registration) {
      if (!registration || typeof document === "undefined") return;
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          void registration.update().catch(() => undefined);
        }
      });
    },
  });
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("找不到 #root 挂载节点");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
