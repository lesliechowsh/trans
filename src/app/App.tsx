import { useEffect } from "react";
import { AutoReceiveBar } from "./components/AutoReceiveBar";
import { Header } from "./components/Header";
import { InstallBanner } from "./components/InstallBanner";
import { LightPanel } from "./components/LightPanel";
import { NearbyNotice } from "./components/NearbyNotice";
import { ReceivePanel } from "./components/ReceivePanel";
import { SendPanel } from "./components/SendPanel";
import { SettingsSheet } from "./components/SettingsSheet";
import { TabBar } from "./components/TabBar";
import { Toasts } from "./components/Toasts";
import { initInstallPrompt } from "./install";
import { runLightLoopback, runSoundLoopback } from "./loopback-actions";
import { maybeAutoStartSound } from "./receive-service";
import { useAppStore } from "./store";

function ActiveMode() {
  const mode = useAppStore((state) => state.mode);
  if (mode === "receive") return <ReceivePanel />;
  if (mode === "light") return <LightPanel />;
  return <SendPanel />;
}

export default function App() {
  const mode = useAppStore((state) => state.mode);
  const settingsOpen = useAppStore((state) => state.settingsOpen);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const setInstallPromptReady = useAppStore((state) => state.setInstallPromptReady);

  useEffect(() => {
    void useAppStore.getState().loadHistory();
  }, []);

  // Always-on receive: start immediately when mic permission is already granted,
  // and re-check when the tab becomes visible again (mobile browsers can suspend
  // capture in the background). First-time permission still needs one tap.
  useEffect(() => {
    void maybeAutoStartSound();
    const onVisible = () => {
      if (document.visibilityState === "visible") void maybeAutoStartSound();
    };
    const onGesture = () => {
      // A user gesture is the safest moment to retry after a transient failure.
      if (!useAppStore.getState().listening) void maybeAutoStartSound();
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

  // Debug/E2E surface. Gated behind an explicit build flag rather than
  // `import.meta.env.DEV`: the browser E2E suite drives a production build, so
  // a DEV-only gate would delete the hook it needs, while shipping it
  // unconditionally hands any same-page script a way to run CPU-heavy loopbacks
  // and read the whole store.
  useEffect(() => {
    if (!import.meta.env.VITE_E2E) return;
    window.__sonicdrop = {
      runLoopback: runSoundLoopback,
      runLightLoopback,
      getState: () => {
        const state = useAppStore.getState();
        return {
          mode: state.mode,
          lightMode: state.lightMode,
          listening: state.listening,
          settings: state.settings,
          historyCount: state.history.length,
          history: state.history,
          incoming: state.incoming,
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
        className="ambient-orb -right-24 top-[-6rem] h-80 w-80 bg-[#3ee9d6]/25"
      />
      <div
        aria-hidden="true"
        className="ambient-orb -left-24 top-40 h-72 w-72 bg-[#5aa9ff]/20"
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
        className="relative z-10 mx-auto w-full max-w-5xl px-4 pb-32 pt-5 md:pb-10"
      >
        <InstallBanner />
        <NearbyNotice />
        <AutoReceiveBar />
        <div key={mode} className="fade-in mt-4">
          <ActiveMode />
        </div>

        <footer className="mt-6 flex flex-wrap items-center justify-between gap-2 px-1 pb-2 text-[11px] text-muted/70">
          <span>不经过服务器 · 收完核对完整性 · 本地存储</span>
          <span>声音约 1.2 kbps · 光码 1.3 KB/帧 · 声音单条上限 512 KiB</span>
        </footer>
      </main>

      <Toasts />
      {settingsOpen ? <SettingsSheet /> : null}
    </div>
  );
}
