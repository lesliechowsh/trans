import { useEffect, useRef } from "react";
import {
  Download,
  Highlighter,
  Info,
  Smartphone,
  X,
} from "lucide-react";
import { useAppStore } from "../store";
import { promptInstall } from "../install";
import { LoopbackSelfTest } from "./LoopbackSelfTest";
import { SettingRow, Switch } from "./ui";

export function SettingsSheet() {
  const setOpen = useAppStore((state) => state.setSettingsOpen);
  const settings = useAppStore((state) => state.settings);
  const updateSetting = useAppStore((state) => state.updateSetting);
  const promptReady = useAppStore((state) => state.installPromptReady);
  const pushToast = useAppStore((state) => state.pushToast);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const previousFocus = document.activeElement;
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
  }, [setOpen]);

  const install = async () => {
    const outcome = await promptInstall();
    if (outcome === "accepted") pushToast("已开始安装声传", "success");
    else if (outcome === "unavailable")
      pushToast("请使用浏览器菜单「安装 / 添加到主屏幕」", "info");
    useAppStore.getState().setInstallPromptReady(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#02060d]/70 backdrop-blur-sm sm:items-center sm:p-6"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        className="glass sheet-enter flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl sm:rounded-3xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/8 px-5 py-4">
          <div>
            <h2 id="settings-title" className="text-base font-semibold text-ink">
              设置与关于
            </h2>
            <p className="mt-0.5 text-[11px] text-muted">声传 SonicDrop · 本地传输，不上传服务器</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={() => setOpen(false)}
            aria-label="关闭设置"
            className="btn-ghost h-9 w-9 shrink-0 rounded-xl p-0"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="scroll-slim flex-1 overflow-y-auto px-5 py-4">
          <section aria-labelledby="settings-prefs">
            <h3
              id="settings-prefs"
              className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted"
            >
              传输偏好
            </h3>
            <div className="mt-1 divide-y divide-white/6">
              <SettingRow
                title="自动复制收到的文本"
                description="默认关闭。开启后收到的文本会直接写入剪贴板——但声音和光码是当面广播，附近的设备也能发出内容，请确认来源后再开启。"
              >
                <Switch
                  checked={settings.autoCopy}
                  onChange={(next) => updateSetting("autoCopy", next)}
                  label="自动复制收到的文本"
                  testId="toggle-auto-copy"
                />
              </SettingRow>
              <SettingRow
                title="自动压缩大图片"
                description="图片大于 400 KB 时压缩至最长边 2048 px、质量 0.8，发送前会显示前后大小。"
              >
                <Switch
                  checked={settings.autoCompress}
                  onChange={(next) => updateSetting("autoCompress", next)}
                  label="自动压缩大图片"
                  testId="toggle-auto-compress"
                />
              </SettingRow>
              <SettingRow
                title="声音兼容模式（12–15 kHz）"
                description="部分廉价扬声器/麦克风在 16 kHz 处截断，收不到标准高频段。兼容模式改用更低频段；接收端始终同时监听两个频段，无需两边都开启。此频段更容易被人耳听到。"
              >
                <Switch
                  checked={settings.soundBand === "compat"}
                  onChange={(next) => updateSetting("soundBand", next ? "compat" : "standard")}
                  label="声音兼容模式（12–15 kHz）"
                  testId="toggle-sound-band"
                />
              </SettingRow>
            </div>
          </section>

          <section aria-labelledby="settings-selftest" className="mt-6">
            <h3
              id="settings-selftest"
              className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted"
            >
              自检
            </h3>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted">
              在浏览器内直接验证调制、信道、解码与校验链路，不使用扬声器、麦克风或摄像头。
            </p>
            <div className="mt-2.5 flex flex-col gap-2.5">
              <LoopbackSelfTest
                transport="sound"
                buttonTestId="btn-loopback"
                resultTestId="loopback-result"
                description="编码 → 18 dB 噪声信道 → 解码 → 组装 → SHA-256 校验。"
              />
              <LoopbackSelfTest
                transport="light"
                buttonTestId="btn-light-loopback-settings"
                resultTestId="light-loopback-result-settings"
                description="逐帧渲染二维码 → jsQR 离线解码 → 组装 → SHA-256 校验。"
              />
            </div>
          </section>

          <section aria-labelledby="settings-install" className="mt-6">
            <h3
              id="settings-install"
              className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted"
            >
              <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
              安装到主屏幕
            </h3>
            <div className="mt-2 space-y-2 rounded-2xl border border-white/8 bg-white/2 p-3.5 text-[12px] leading-relaxed text-muted">
              <p>
                <span className="font-medium text-ink/90">iPhone / iPad：</span>
                用 Safari 打开 → 分享按钮 → 「添加到主屏幕」。
              </p>
              <p>
                <span className="font-medium text-ink/90">Android：</span>
                Chrome 菜单 → 「安装应用」或「添加到主屏幕」。
              </p>
              <p>
                <span className="font-medium text-ink/90">桌面 Chrome / Edge：</span>
                点击地址栏右侧的安装图标，或浏览器菜单中的「安装声传」。
              </p>
              {promptReady ? (
                <button
                  type="button"
                  onClick={() => void install()}
                  className="btn-secondary mt-1 px-3 py-2 text-xs"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  立即安装
                </button>
              ) : null}
            </div>
          </section>

          <section aria-labelledby="settings-notes" className="mt-6">
            <h3
              id="settings-notes"
              className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted"
            >
              <Info className="h-3.5 w-3.5" aria-hidden="true" />
              兼容性与限制
            </h3>
            <ul className="mt-2 space-y-1.5 rounded-2xl border border-white/8 bg-white/2 p-3.5 text-[12px] leading-relaxed text-muted">
              <li>
                声音的实际净载荷速度约 1.1–1.4 kbps（2.5 kbps 是物理层裸速率，还要算喷泉码修复包与清单重播）。默认载波在 16–19 kHz 高频段；避开了 20 kHz 设备滚降以保证可接收，但部分人仍会听到轻微高频声。觉得刺耳时请调低系统音量。设备在 16 kHz 处截断时，打开「声音兼容模式」改用 12–15 kHz 发送（接收端自动同时监听两个频段）。
              </li>
              <li>
                常驻接收：授权麦克风后打开页面即自动聆听，切换标签也不中断；播放声音时会临时暂停以免自收自发。
              </li>
              <li>光码每帧约 1.3 KB，默认 6 fps，可在 3–12 fps 之间调节；屏幕越大越清晰。</li>
              <li>
                声音单条上限 512 KiB（512 KiB 已需约 1 小时，再大很难一口气传完），光码单条上限 4 MiB。
              </li>
              <li>麦克风与摄像头需要安全上下文：HTTPS 或 localhost。</li>
              <li>建议使用最新版 Chrome / Edge / Safari；传输时请保持页面在前台。</li>
              <li>
                声音和光码都是当面广播：附近的设备能听到、也能拍到，所以发送前请确认周围没人能看到屏幕或听到声音。数据不经过任何服务器。
              </li>
            </ul>
          </section>

          <section className="mt-6 rounded-2xl border border-sonic/20 bg-sonic/6 p-3.5">
            <p className="flex items-center gap-2 text-xs font-medium text-sonic-soft">
              <Highlighter className="h-4 w-4" aria-hidden="true" />
              声传 SonicDrop 0.1.0
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              用声音与光在手机和电脑之间搬运剪贴板、图片与文件。没有账号，没有云端；数据不经过服务器，只在两台设备之间传递。
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
