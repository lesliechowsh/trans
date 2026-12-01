import { useEffect } from "react";
import { Header } from "./components/Header";
import { InstallBanner } from "./components/InstallBanner";
import { NearbyNotice } from "./components/NearbyNotice";
import { ReceiveView } from "./components/ReceiveView";
import { SendView } from "./components/SendView";
import { SettingsSheet } from "./components/SettingsSheet";
import { TabBar } from "./components/TabBar";
import { Toasts } from "./components/Toasts";
import * as engine from "./engine";
import { initInstallPrompt } from "./install";
import { maybeAutoStartAcousticReceive } from "./receive-service";
import { useAppStore } from "./store";
import { consumeShareTargetQuery } from "./util";

export default function App() {
  const tab = useAppStore((state) => state.tab);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const setInstallPromptReady = useAppStore((state) => state.setInstallPromptReady);

  useEffect(() => {
    void engine.initCoreRuntime().catch(() => undefined);
    void useAppStore.getState().loadHistory();

    // Handle Android PWA Web Share Target prefill (`?title=&text=&url=`)
    const shared = consumeShareTargetQuery();
    if (shared) {
      const store = useAppStore.getState();
      store.setDraftText(shared);
      store.setTab("send");
      store.pushToast("已载入分享内容，点击即可发送", "info");
    }
  }, []);

  // Always-on ultrasonic listen when mic permission was already granted.
  useEffect(() => {
    void maybeAutoStartAcousticReceive();
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void maybeAutoStartAcousticReceive();
      }
    };
    const onGesture = () => {
      if (!useAppStore.getState().listening) {
        void maybeAutoStartAcousticReceive();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pointerdown", onGesture, { once: true });
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pointerdown", onGesture);
    };
  }, []);

  useEffect(() => {
    return initInstallPrompt((available) => setInstallPromptReady(available));
  }, [setInstallPromptReady]);

  // E2E verification hook — strictly gated behind `VITE_E2E === "1"` so shipping
  // production builds statically tree-shake `__sonicdrop` out of dist/assets/*.js.
  useEffect(() => {
    if (import.meta.env.VITE_E2E !== "1") return;
    window.__sonicdrop = {
      runAcousticLoopback: async () => {
        const store = useAppStore.getState();
        store.setLoopbackRunning("acoustic", true);
        const report = await engine.runAcousticLoopback();
        useAppStore.getState().setLoopback("acoustic", report);
        return report;
      },
      runOpticalLoopback: async () => {
        const store = useAppStore.getState();
        store.setLoopbackRunning("optical", true);
        const report = await engine.runOpticalLoopback();
        useAppStore.getState().setLoopback("optical", report);
        return report;
      },
      getState: () => {
        const state = useAppStore.getState();
        return {
          tab: state.tab,
          sendChannel: state.sendChannel,
          receiveMode: state.receiveMode,
          listening: state.listening,
          settings: state.settings,
          incomingCount: state.incoming.length,
          historyCount: state.history.length,
          loopback: state.loopback,
        };
      },
    };
    return () => {
      delete window.__sonicdrop;
    };
  }, []);

  return (
    <div className="relative min-h-dvh overflow-x-hidden">
      <div
        aria-hidden="true"
        className="ambient-orb -right-24 top-[-6rem] h-80 w-80 bg-[#3ee9d6]/22"
      />
      <div
        aria-hidden="true"
        className="ambient-orb -left-24 top-40 h-72 w-72 bg-[#5aa9ff]/18"
        style={{ animationDelay: "-7s" }}
      />

      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-abyss focus:px-3 focus:py-2 focus:text-sm focus:text-ink"
      >
        跳到主要内容
      </a>

      <Header onOpenSettings={() => setSettingsOpen(true)} />
      <TabBar />

      <main
        id="main"
        className="relative z-10 mx-auto w-full max-w-5xl px-4 pb-32 pt-4 md:pb-10"
      >
        <InstallBanner />
        <NearbyNotice />

        <div key={tab} className="fade-in mt-3">
          {tab === "send" ? <SendView /> : <ReceiveView />}
        </div>

        <footer className="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-white/6 px-1 pt-4 text-[11px] text-muted/75">
          <span>不经过服务器 · 端到端 SHA-256 核对 · 本地离线 PWA</span>
          <span>无声超声波 18.5–20 kHz (≤4 KB) · Base45 喷泉光码 (≤4 MB)</span>
        </footer>
      </main>

      <Toasts />
      <SettingsSheet />
    </div>
  );
}
