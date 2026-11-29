import { Download, Smartphone, X } from "lucide-react";
import { useAppStore } from "../store";
import { hasInstallPrompt, promptInstall } from "../install";
import { isIosDevice, isStandalone } from "../util";

export function InstallBanner() {
  const dismissed = useAppStore((state) => state.installDismissed);
  const promptReady = useAppStore((state) => state.installPromptReady);
  const dismiss = useAppStore((state) => state.dismissInstallBanner);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const pushToast = useAppStore((state) => state.pushToast);

  if (dismissed || isStandalone()) return null;

  const ios = isIosDevice();

  const install = async () => {
    if (!hasInstallPrompt()) {
      setSettingsOpen(true);
      return;
    }
    const outcome = await promptInstall();
    if (outcome === "accepted") {
      pushToast("已开始安装声传", "success");
    } else if (outcome === "dismissed") {
      pushToast("已取消安装，可稍后再试", "info");
    } else {
      pushToast("当前浏览器未提供安装入口，请使用浏览器菜单添加到主屏幕", "info");
    }
    useAppStore.getState().setInstallPromptReady(hasInstallPrompt());
  };

  return (
    <aside
      data-testid="install-banner"
      aria-label="安装应用提示"
      className="glass fade-in relative mx-auto mt-5 flex w-full max-w-5xl items-center gap-3 rounded-2xl px-4 py-3"
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sonic/12 text-sonic">
        <Smartphone className="h-5 w-5" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-ink">安装声传，像 App 一样使用</p>
        <p className="mt-0.5 line-clamp-2 text-xs text-muted">
          {ios
            ? "在 Safari 分享菜单中选「添加到主屏幕」。"
            : promptReady
              ? "安装后可全屏运行，离线打开，随时传输。"
              : "使用浏览器菜单「安装 / 添加到主屏幕」即可。"}
        </p>
      </div>
      <button
        type="button"
        onClick={() => void install()}
        aria-label={promptReady ? "立即安装声传" : "查看安装方法"}
        className="btn-secondary shrink-0 px-3 py-2 text-xs"
      >
        <Download className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="hidden sm:inline">{promptReady ? "立即安装" : "安装方法"}</span>
      </button>
      <button
        type="button"
        onClick={dismiss}
        aria-label="关闭安装提示"
        className="btn-ghost h-8 w-8 shrink-0 rounded-lg p-0"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </aside>
  );
}
