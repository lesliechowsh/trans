import { useEffect, useState } from "react";
import { Settings2, WifiOff } from "lucide-react";

export function Header({ onOpenSettings }: { onOpenSettings: () => void }) {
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

  return (
    <>
      <header className="safe-top fixed inset-x-0 top-0 z-40 border-b border-white/8 bg-[#07111f]">
        <div className="mx-auto flex h-15 w-full max-w-3xl items-center justify-between gap-3 px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <img
              src={`${import.meta.env.BASE_URL}icon.svg`}
              alt=""
              aria-hidden="true"
              className="h-9 w-9 shrink-0 rounded-xl ring-1 ring-sonic/25"
            />
            <div className="min-w-0">
              <h1
                data-testid="app-title"
                className="truncate text-base font-semibold tracking-tight text-ink"
              >
                光传
              </h1>
              <p className="truncate text-[11px] text-muted">
                免网扫码传文字、图片和文件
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
      <div aria-hidden="true" className="header-spacer" />
    </>
  );
}
