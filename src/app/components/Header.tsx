import { useEffect, useState } from "react";
import { Mic, MicOff, Radio, Settings2, WifiOff } from "lucide-react";
import clsx from "clsx";
import * as engine from "../engine";
import { useAppStore } from "../store";
import {
  startAcousticReceiveService,
  stopAcousticReceiveService,
} from "../receive-service";

export function Header({ onOpenSettings }: { onOpenSettings: () => void }) {
  const listening = useAppStore((state) => state.listening);
  const receiveStarting = useAppStore((state) => state.receiveStarting);
  const receiveError = useAppStore((state) => state.receiveError);

  const [offline, setOffline] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const toggleMic = () => {
    if (listening || receiveStarting) {
      void stopAcousticReceiveService();
    } else {
      engine.primeAudio();
      void startAcousticReceiveService();
    }
  };

  return (
    <header className="safe-top sticky top-0 z-30 border-b border-white/6 bg-[#07111f]/75 backdrop-blur-xl">
      <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-beacon/30 via-sonic/25 to-sonic-soft/20 ring-1 ring-sonic/35">
            <Radio className="h-4.5 w-4.5 text-sonic" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h1
              data-testid="app-title"
              className="truncate text-base font-semibold tracking-tight text-ink"
            >
              声传
            </h1>
            <p className="truncate text-[11px] text-muted">
              免网近场传文字、图片和文件
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {offline ? (
            <span
              data-testid="offline-badge"
              className="inline-flex items-center gap-1 rounded-full border border-emerald-400/35 bg-emerald-400/12 px-2.5 py-1 text-[11px] font-medium text-emerald-200"
            >
              <WifiOff className="h-3 w-3" aria-hidden="true" />
              离线可用
            </span>
          ) : null}

          <button
            type="button"
            data-testid="header-mic-status"
            onClick={toggleMic}
            title={listening ? "点击暂停声音接收" : "点击开启声音接收"}
            className={clsx(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition",
              listening
                ? "border-sonic/45 bg-sonic/12 text-sonic-soft hover:bg-sonic/20"
                : receiveError
                  ? "border-rose-400/35 bg-rose-400/10 text-rose-200 hover:bg-rose-400/18"
                  : "border-white/12 bg-white/5 text-muted hover:border-white/25 hover:text-ink",
            )}
          >
            {listening ? (
              <>
                <span className="pulse-dot h-2 w-2 rounded-full bg-sonic" aria-hidden="true" />
                <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">声音接收中</span>
              </>
            ) : (
              <>
                <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">
                  {receiveStarting ? "启动中…" : "未开启"}
                </span>
              </>
            )}
          </button>

          <button
            type="button"
            data-testid="settings-button"
            onClick={onOpenSettings}
            aria-label="设置"
            className="btn-secondary h-9 w-9 rounded-xl p-0"
          >
            <Settings2 className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}
