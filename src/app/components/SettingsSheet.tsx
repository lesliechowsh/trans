import { useEffect } from "react";
import {
  Activity,
  CheckCircle2,
  Download,
  Loader2,
  QrCode,
  Radio,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { ACOUSTIC_PROFILES } from "../../core/acoustic";
import { OPTICAL_DENSITY_LIST } from "../../core/optical";
import * as engine from "../engine";
import { hasInstallPrompt, promptInstall } from "../install";
import { useAppStore } from "../store";
import type { AcousticProfileId, LoopbackReport, OpticalDensityId } from "../types";
import { SettingRow, Switch } from "./ui";

const PROFILE_OPTIONS: ReadonlyArray<{ id: AcousticProfileId; label: string }> = [
  { id: "ultra-silent", label: `极致无声 (${ACOUSTIC_PROFILES["ultra-silent"].label})` },
  { id: "high-silent", label: `极高无声 (${ACOUSTIC_PROFILES["high-silent"].label})` },
  { id: "fast-silent", label: `快速无声 (${ACOUSTIC_PROFILES["fast-silent"].label})` },
  { id: "robust-silent", label: `稳健无声 (${ACOUSTIC_PROFILES["robust-silent"].label})` },
];

function LoopbackBadge({
  report,
  running,
  testId,
}: {
  report?: LoopbackReport;
  running: boolean;
  testId: string;
}) {
  const details = report ? JSON.stringify(report) : undefined;
  return (
    <div
      data-testid={testId}
      data-details={details}
      aria-live="polite"
      className="mt-2 rounded-xl border border-white/8 bg-[#050e1a]/70 px-3 py-2 text-xs"
    >
      {running ? (
        <span className="inline-flex items-center gap-1.5 text-sonic-soft">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          正在运行端到端回环测试…
        </span>
      ) : report ? (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span
              className={
                report.pass
                  ? "inline-flex items-center gap-1 font-semibold text-emerald-300"
                  : "inline-flex items-center gap-1 font-semibold text-rose-300"
              }
            >
              {report.pass ? (
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {report.pass ? "PASS" : "FAIL"}
            </span>
            <span className="text-[11px] tabular text-muted">
              {report.packetsDecoded}/{report.packetsSent} 帧 · {report.durationMs} ms
              {report.leakageDbc !== undefined ? ` · ${report.leakageDbc} dBc` : ""}
            </span>
          </div>
          <p className="text-[11px] leading-relaxed text-muted">{report.detail}</p>
        </div>
      ) : (
        <span className="text-muted">尚未运行</span>
      )}
    </div>
  );
}

export function SettingsSheet() {
  const open = useAppStore((state) => state.settingsOpen);
  const setOpen = useAppStore((state) => state.setSettingsOpen);
  const settings = useAppStore((state) => state.settings);
  const updateSetting = useAppStore((state) => state.updateSetting);
  const loopback = useAppStore((state) => state.loopback);
  const loopbackRunning = useAppStore((state) => state.loopbackRunning);
  const setLoopback = useAppStore((state) => state.setLoopback);
  const setLoopbackRunning = useAppStore((state) => state.setLoopbackRunning);
  const clearAllHistory = useAppStore((state) => state.clearAllHistory);
  const installPromptReady = useAppStore((state) => state.installPromptReady);
  const pushToast = useAppStore((state) => state.pushToast);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  const triggerAcousticLoopback = async () => {
    if (loopbackRunning.acoustic) return;
    setLoopbackRunning("acoustic", true);
    const report = await engine.runAcousticLoopback();
    setLoopback("acoustic", report);
  };

  const triggerOpticalLoopback = async () => {
    if (loopbackRunning.optical) return;
    setLoopbackRunning("optical", true);
    const report = await engine.runOpticalLoopback();
    setLoopback("optical", report);
  };

  const handleInstall = async () => {
    if (!hasInstallPrompt()) {
      pushToast("请在浏览器菜单中选择「安装」或「添加到主屏幕」", "info");
      return;
    }
    const outcome = await promptInstall();
    if (outcome === "accepted") pushToast("已开始安装声传 PWA", "success");
    useAppStore.getState().setInstallPromptReady(hasInstallPrompt());
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/65 p-3 backdrop-blur-sm sm:items-center"
      onClick={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        className="glass sheet-enter max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-3xl p-5 scroll-slim"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/8 pb-3">
          <div>
            <h2 id="settings-dialog-title" className="text-base font-semibold text-ink">
              设置与端到端自检
            </h2>
            <p className="mt-0.5 text-xs text-muted">SonicDrop 2.0 · 100% 本地离线引擎</p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="关闭设置"
            className="btn-ghost h-8 w-8 rounded-xl p-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Diagnostics / Loopback Self-Tests */}
        <section className="mt-4 rounded-2xl border border-white/8 bg-[#050e1a]/50 p-3.5">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-sonic-soft">
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            端到端离线回环自检
          </h3>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">
            不依赖扬声器/麦克风/相机，直接验证打包、无声频谱泄漏（≤ -70 dBc）、Base45 + ZXing WASM 与 SHA-256 完整性。
          </p>

          <div className="mt-3 space-y-3">
            <div>
              <button
                type="button"
                data-testid="btn-acoustic-loopback"
                onClick={() => void triggerAcousticLoopback()}
                disabled={loopbackRunning.acoustic}
                className="btn-secondary w-full py-2 text-xs"
              >
                <Radio className="h-3.5 w-3.5 text-sonic" aria-hidden="true" />
                运行无声声波回环自检（19 kHz + 频谱泄漏门禁）
              </button>
              <LoopbackBadge
                report={loopback.acoustic}
                running={loopbackRunning.acoustic}
                testId="acoustic-loopback-result"
              />
            </div>

            <div>
              <button
                type="button"
                data-testid="btn-optical-loopback"
                onClick={() => void triggerOpticalLoopback()}
                disabled={loopbackRunning.optical}
                className="btn-secondary w-full py-2 text-xs"
              >
                <QrCode className="h-3.5 w-3.5 text-beacon" aria-hidden="true" />
                运行高速光码回环自检（uqr + ZXing WASM + RaptorQ）
              </button>
              <LoopbackBadge
                report={loopback.optical}
                running={loopbackRunning.optical}
                testId="optical-loopback-result"
              />
            </div>
          </div>
        </section>

        {/* Preferences */}
        <div className="mt-3 divide-y divide-white/8">
          <SettingRow
            title="收到文本后自动复制"
            description="默认关闭。声波与光码属于近场广播通道，开启后收到即写入剪贴板。"
          >
            <Switch
              checked={settings.autoCopy}
              onChange={(next) => updateSetting("autoCopy", next)}
              label="收到文本后自动复制"
              testId="switch-auto-copy"
            />
          </SettingRow>

          <SettingRow
            title="发送图片时自动压缩"
            description="超过 400 KB 的图片先本地压缩，大幅缩短传输时间。"
          >
            <Switch
              checked={settings.autoCompress}
              onChange={(next) => updateSetting("autoCompress", next)}
              label="发送图片时自动压缩"
              testId="switch-auto-compress"
            />
          </SettingRow>

          <SettingRow
            title="默认无声超声波档位"
            description="19.0 kHz 单音模式零互调失真，对绝大多数人完全不可闻。"
          >
            <select
              aria-label="默认无声超声波档位"
              value={settings.acousticProfile}
              onChange={(e) => updateSetting("acousticProfile", e.target.value as AcousticProfileId)}
              className="field h-9 w-44 px-2 text-xs"
            >
              {PROFILE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </SettingRow>

          <SettingRow
            title="默认光码密度"
            description="稳健适合小屏/弱光；均衡适合日常；极速适合大屏传输大文件。"
          >
            <select
              aria-label="默认光码密度"
              value={settings.opticalDensity}
              onChange={(e) => updateSetting("opticalDensity", e.target.value as OpticalDensityId)}
              className="field h-9 w-36 px-2 text-xs"
            >
              {OPTICAL_DENSITY_LIST.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label} ({preset.targetFps} fps)
                </option>
              ))}
            </select>
          </SettingRow>
        </div>

        {/* Footer Actions */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-white/8 pt-4">
          <button
            type="button"
            onClick={() => void handleInstall()}
            className="btn-secondary px-3.5 py-2 text-xs"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {installPromptReady ? "安装为离线 App" : "PWA 安装说明"}
          </button>

          <button
            type="button"
            onClick={() => {
              void clearAllHistory().then(() => pushToast("已清空本地历史记录", "info"));
            }}
            className="btn-ghost px-3 py-2 text-xs text-rose-300 hover:bg-rose-400/10"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            清空历史
          </button>
        </div>
      </div>
    </div>
  );
}
