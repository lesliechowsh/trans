import { Mic, MicOff, Radio, Settings2 } from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "../store";
import {
  startAcousticReceiveService,
  stopAcousticReceiveService,
} from "../receive-service";

export function Header({ onOpenSettings }: { onOpenSettings: () => void }) {
  const listening = useAppStore((state) => state.listening);
  const receiveStarting = useAppStore((state) => state.receiveStarting);
  const receiveError = useAppStore((state) => state.receiveError);

  const toggleMic = () => {
    if (listening || receiveStarting) {
      void stopAcousticReceiveService();
    } else {
      void startAcousticReceiveService();
    }
  };

  return (
    <header className="sticky top-0 z-30 border-b border-white/6 bg-[#07111f]/75 backdrop-blur-xl">
      <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-beacon/30 via-sonic/25 to-sonic-soft/20 ring-1 ring-sonic/35">
            <Radio className="h-4.5 w-4.5 text-sonic" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1
                data-testid="app-title"
                className="truncate text-base font-semibold tracking-tight text-ink"
              >
                声传 SonicDrop
              </h1>
              <span className="hidden rounded-full border border-sonic/25 bg-sonic/10 px-2 py-0.5 text-[10px] font-medium text-sonic-soft sm:inline-flex">
                无声声波 · 极速光码
              </span>
            </div>
            <p className="hidden text-[11px] text-muted sm:block">
              零网络 · 19 kHz 人耳无感超声波 + Base45 喷泉光码
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="header-mic-status"
            onClick={toggleMic}
            title={listening ? "点击暂停无声后台监听" : "点击开启无声后台监听"}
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
                <span className="hidden xs:inline sm:inline">无声监听中</span>
              </>
            ) : (
              <>
                <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden xs:inline sm:inline">
                  {receiveStarting ? "启动中…" : "未监听"}
                </span>
              </>
            )}
          </button>

          <button
            type="button"
            data-testid="settings-button"
            onClick={onOpenSettings}
            aria-label="设置与自检"
            className="btn-secondary h-9 w-9 rounded-xl p-0"
          >
            <Settings2 className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}
