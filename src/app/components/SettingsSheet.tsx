import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Download,
  Loader2,
  QrCode,
  Radio,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import * as engine from "../engine";
import { hasInstallPrompt, promptInstall } from "../install";
import { useAppStore } from "../store";
import type { LoopbackReport } from "../types";
import { isIosDevice } from "../util";
import { SettingRow, Switch } from "./ui";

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
          正在检测…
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
              {report.packetsDecoded}/{report.packetsSent} · {report.durationMs} ms
            </span>
          </div>
          <p className="text-[11px] leading-relaxed text-muted">{report.detail}</p>
        </div>
      ) : (
        <span className="text-muted">尚未检测</span>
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
  const [installGuideOpen, setInstallGuideOpen] = useState(false);

  const closeSheet = useCallback(() => {
    setInstallGuideOpen(false);
    setOpen(false);
  }, [setOpen]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeSheet();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeSheet]);

  if (!open) return null;

  const ios = isIosDevice();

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
      setInstallGuideOpen((v) => !v);
      pushToast(
        ios
          ? "在 Safari 点底部分享按钮，选择「添加到主屏幕」"
          : "请在浏览器菜单中选择「安装」或「添加到主屏幕」",
        "info",
      );
      return;
    }
    const outcome = await promptInstall();
    if (outcome === "accepted") {
      pushToast("已开始添加到主屏幕", "success");
    } else if (outcome === "dismissed") {
      pushToast("已取消安装，可随时在这里重新打开", "info");
    } else {
      setInstallGuideOpen(true);
      pushToast(
        ios
          ? "在 Safari 点底部分享按钮，选择「添加到主屏幕」"
          : "请在浏览器菜单中选择「安装」或「添加到主屏幕」",
        "info",
      );
    }
    useAppStore.getState().setInstallPromptReady(hasInstallPrompt());
  };

  return (
    <div
      data-testid="settings-backdrop"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/65 p-3 backdrop-blur-sm sm:items-center"
      onClick={closeSheet}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        className="glass sheet-enter max-h-[88dvh] w-full max-w-md overflow-y-auto rounded-3xl p-5 scroll-slim"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/8 pb-3">
          <h2 id="settings-dialog-title" className="text-base font-semibold text-ink">
            设置
          </h2>
          <button
            type="button"
            onClick={closeSheet}
            aria-label="关闭设置"
            className="btn-ghost h-8 w-8 rounded-xl p-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Clean Consumer Preferences */}
        <div className="mt-2 divide-y divide-white/8">
          <SettingRow
            title="收到文字后自动复制"
            description="默认关闭，避免附近其他设备覆盖你的剪贴板。"
          >
            <Switch
              checked={settings.autoCopy}
              onChange={(next) => updateSetting("autoCopy", next)}
              label="收到文字后自动复制"
              testId="switch-auto-copy"
            />
          </SettingRow>

          <SettingRow
            title="发送图片前自动压缩"
            description="默认关闭（始终保留原图无损）。开启后将自动缩小图片并降低画质以加快传输。"
          >
            <Switch
              checked={settings.autoCompress}
              onChange={(next) => updateSetting("autoCompress", next)}
              label="发送图片前自动压缩"
              testId="switch-auto-compress"
            />
          </SettingRow>
        </div>

        {/* Utility Actions */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-white/8 pt-4">
          <button
            type="button"
            data-testid="btn-settings-install"
            onClick={() => void handleInstall()}
            className="btn-secondary px-3.5 py-2 text-xs"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {installPromptReady ? "添加到主屏幕" : "离线安装方法"}
          </button>

          <button
            type="button"
            data-testid="btn-clear-history"
            onClick={() => {
              void clearAllHistory().then(() => pushToast("已清空接收记录", "info"));
            }}
            className="btn-ghost px-3 py-2 text-xs text-rose-300 hover:bg-rose-400/10"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            清空接收记录
          </button>
        </div>

        {installGuideOpen ? (
          <div
            data-testid="install-guide-card"
            className="mt-3 rounded-2xl border border-sonic/25 bg-sonic/8 px-3.5 py-3 text-xs leading-relaxed text-ink"
          >
            <p className="font-semibold text-sonic-soft">
              {ios ? "iPhone / iPad 安装步骤" : "离线安装到桌面"}
            </p>
            <ol className="mt-1.5 list-inside list-decimal space-y-1 text-muted">
              {ios ? (
                <>
                  <li>用 Safari 打开本页面，轻点底部（或右上角）的「分享」图标。</li>
                  <li>向下滑动选择「添加到主屏幕」，之后断网也能直接打开使用。</li>
                </>
              ) : (
                <>
                  <li>点击浏览器地址栏右侧或菜单中的「安装应用 / 添加到主屏幕」。</li>
                  <li>安装后可作为独立应用打开，离线状态下也能正常传输。</li>
                </>
              )}
            </ol>
          </div>
        ) : null}

        {/* Collapsed Diagnostics (keeps normal UI spotless) */}
        <details
          data-testid="advanced-diagnostics"
          className="mt-4 rounded-2xl border border-white/8 bg-[#050e1a]/50 px-3.5 py-2.5"
        >
          <summary className="cursor-pointer select-none text-xs font-medium text-muted hover:text-ink">
            设备诊断
          </summary>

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
                声音通道自检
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
                扫码通道自检
              </button>
              <LoopbackBadge
                report={loopback.optical}
                running={loopbackRunning.optical}
                testId="optical-loopback-result"
              />
            </div>
          </div>
        </details>
      </div>
    </div>
  );
}
