import { Ear, Pause, Play } from "lucide-react";
import { useAppStore } from "../store";
import { receiveHealthLabel } from "../receive-health";
import { isAutoReceiveEnabled, startSoundReceive, stopSoundReceive } from "../receive-service";

/**
 * Always-visible receiver status. The microphone session is app-level, so this
 * bar is the single place to turn "常驻接收" on/off regardless of the open tab.
 */
export function AutoReceiveBar() {
  const listening = useAppStore((state) => state.listening);
  const starting = useAppStore((state) => state.receiveStarting);
  const error = useAppStore((state) => state.receiveError);
  const health = useAppStore((state) => state.receiveHealth);
  const incoming = useAppStore((state) => state.incoming);

  const live = health.state === "listening" || health.state === "receiving";
  const warn =
    health.state === "silent" ||
    health.state === "signal-no-frame" ||
    health.state === "decode-failing" ||
    health.state === "no-audio" ||
    health.state === "background";
  const bad = health.state === "error";
  const dotClass = live
    ? "bg-sonic shadow-[0_0_8px_rgba(62,233,214,0.9)]"
    : bad
      ? "bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.8)]"
      : warn
        ? "bg-amber-300 shadow-[0_0_8px_rgba(252,211,77,0.7)]"
        : "bg-white/25";

  return (
    <div
      data-testid="auto-receive-bar"
      className="glass-soft mt-3 flex flex-wrap items-center gap-2 rounded-2xl px-3 py-2 text-xs"
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
      <span
        data-testid="auto-receive-health"
        data-state={health.state}
        className="min-w-0 flex-1 text-muted"
      >
        {starting ? (
          "正在请求麦克风权限…"
        ) : error ? (
          <span className="text-rose-200">{error}</span>
        ) : health.state === "off" ? (
          "常驻接收已暂停"
        ) : live ? (
          <span className="text-ink/90">
            {health.state === "receiving" ? "常驻接收中 · 正在接收数据" : "常驻接收中 · 等待数据帧"}
          </span>
        ) : (
          <span className={bad ? "text-rose-200" : "text-amber-200/90"}>
            {receiveHealthLabel(health)}
          </span>
        )}
      </span>
      {incoming.length > 0 ? (
        <span className="chip tabular">{incoming.length} 条消息</span>
      ) : null}
      {listening ? (
        <button
          type="button"
          onClick={() => void stopSoundReceive()}
          className="btn-ghost h-8 px-2.5 text-[11px]"
        >
          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
          暂停
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void startSoundReceive()}
          disabled={starting}
          className="btn-secondary h-8 px-2.5 text-[11px]"
        >
          {isAutoReceiveEnabled() ? (
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Ear className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          开启接收
        </button>
      )}
    </div>
  );
}
