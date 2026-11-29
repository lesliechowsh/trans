import { AlertTriangle, Ear, RefreshCw, ShieldCheck, Square } from "lucide-react";
import { useAppStore } from "../store";
import {
  isAutoReceiveEnabled,
  restartSoundReceive,
  setAutoReceiveEnabled,
  startSoundReceive,
  stopSoundReceive,
} from "../receive-service";
import { receiveHealthLabel } from "../receive-health";
import { formatBytes } from "../util";
import { HistoryList } from "./HistoryList";
import { IncomingList } from "./IncomingList";
import { ProgressBar, StatusPill } from "./ui";
import { Waveform } from "./Waveform";

export function ReceivePanel() {
  const listening = useAppStore((state) => state.listening);
  const starting = useAppStore((state) => state.receiveStarting);
  const error = useAppStore((state) => state.receiveError);
  const level = useAppStore((state) => state.level);
  const stats = useAppStore((state) => state.receiveStats);
  const health = useAppStore((state) => state.receiveHealth);
  const incoming = useAppStore((state) => state.incoming);

  const receivingCards = incoming.filter((item) => item.status === "receiving").length;
  const decodeSuccess = stats.framesDecoded;
  const healthTone =
    health.state === "receiving" || health.state === "listening"
      ? "live"
      : health.state === "error" ||
          health.state === "no-audio" ||
          health.state === "signal-no-frame" ||
          health.state === "decode-failing" ||
          health.state === "background"
        ? "warn"
        : "idle";
  const lastFrameText =
    health.lastFrameAgeMs === null
      ? "尚未收到数据帧"
      : `最后数据帧 ${Math.max(0, Math.round(health.lastFrameAgeMs / 1000))} 秒前`;
  const warning =
    health.state === "no-audio"
      ? "麦克风没有产生音频数据。请重新开启麦克风；若仍失败，检查麦克风权限或是否被其他应用占用。"
      : health.state === "signal-no-frame"
        ? "检测到声音，但没有识别到数据帧。请确认发送端正在播放、两台设备靠近、发送端音量足够。若某台设备在 16 kHz 截止，请让发送端改用设置里的「声音兼容模式」。"
        : health.state === "decode-failing"
          ? "检测到数据帧但解码失败。请靠近设备、降低环境噪音、调高发送端音量；持续失败时改用光码。"
          : health.state === "silent"
            ? "输入电平很低。若发送端正在播放，请靠近设备或调高音量；也可能是这台设备的高频响应较差，可让发送端切到「声音兼容模式」。"
            : health.state === "background"
              ? "页面在后台时浏览器可能暂停麦克风，返回前台后会自动恢复。"
              : null;

  return (
    <section className="flex flex-col gap-4" aria-labelledby="receive-heading">
      <div className="glass rounded-3xl p-4 md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2
              id="receive-heading"
              className="flex items-center gap-2 text-lg font-semibold text-ink"
            >
              <Ear className="h-5 w-5 text-sonic" aria-hidden="true" />
              接收
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              常驻接收：页面打开后持续等待，声音或光码一到就显示；文本可直接复制，文件按需下载。
            </p>
          </div>
          <div data-testid="receive-health" data-state={health.state}>
            <StatusPill tone={healthTone}>{receiveHealthLabel(health)}</StatusPill>
          </div>
        </div>

        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          <button
            type="button"
            data-testid="btn-listen"
            onClick={() => void startSoundReceive()}
            disabled={listening || starting}
            className="btn-primary h-16 flex-1 px-6 text-base"
          >
            <Ear className="h-5 w-5" aria-hidden="true" />
            {starting ? "正在启动麦克风…" : listening ? "正在聆听声音…" : "开启常驻接收"}
          </button>
          {listening ? (
            <button
              type="button"
              data-testid="btn-stop"
              onClick={() => void stopSoundReceive()}
              className="btn-secondary h-16 px-6 text-base"
            >
              <Square className="h-5 w-5" aria-hidden="true" />
              暂停
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setAutoReceiveEnabled(!isAutoReceiveEnabled())}
              className="btn-secondary h-16 px-5 text-sm"
            >
              {isAutoReceiveEnabled() ? "关闭自动接收" : "恢复自动接收"}
            </button>
          )}
        </div>

        <Waveform active={listening} level={listening ? level : 0} className="mt-4" />

        <div
          data-testid="receive-progress"
          aria-live="polite"
          aria-atomic="false"
          className="rounded-xl border border-white/8 bg-[#050e1a]/60 px-3 py-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-muted">
            <span className="tabular">
              电平 <span className="text-ink/90">{Math.round(level * 100)}%</span>
            </span>
            <span className="tabular">
              帧：识别 {stats.framesSeen} · 解码 {stats.framesDecoded} · 失败 {stats.framesFailed}
            </span>
            <span data-testid="receive-last-frame" className="tabular">
              {lastFrameText}
            </span>
            <span className="tabular">
              {receivingCards > 0 ? `${receivingCards} 条消息接收中` : "等待消息"}
            </span>
          </div>
          <ProgressBar
            className="mt-2"
            value={decodeSuccess}
            max={Math.max(stats.framesDecoded + stats.framesFailed, 1)}
            label="声音帧解码成功率"
            tone="beacon"
          />
        </div>

        {warning ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/8 px-3 py-2.5 text-xs leading-relaxed text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p data-testid="receive-warning">{warning}</p>
              {health.state === "no-audio" ? (
                <button
                  type="button"
                  data-testid="btn-resume-receive"
                  onClick={() => void restartSoundReceive()}
                  className="btn-secondary mt-2 px-3 py-2 text-xs"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  重新开启麦克风
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-400/8 px-3 py-2.5 text-xs leading-relaxed text-rose-200">
            <div>
              <p>{error}</p>
              <p className="mt-1 text-rose-200/70">
                声音接收需要浏览器允许麦克风，并通过 HTTPS 或 localhost 打开页面。
              </p>
            </div>
          </div>
        ) : null}

        <p className="mt-3 flex items-start gap-2 text-[11px] leading-relaxed text-muted">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sonic" aria-hidden="true" />
          采样率需为 48 kHz；设备不支持时会明确提示，可改用光码传输。整个过程不经过网络。
        </p>
      </div>

      <div className="glass rounded-3xl p-4 md:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">收到的消息</h3>
          {incoming.length > 0 ? (
            <span className="text-[11px] text-muted">
              单条最大 {formatBytes(4 * 1024 * 1024)} · 收完核对 SHA-256
            </span>
          ) : null}
        </div>
        <IncomingList emptyHint="保持接收即可自动出现；文本可直接复制，文件点击下载。" />
      </div>

      <HistoryList />
    </section>
  );
}
