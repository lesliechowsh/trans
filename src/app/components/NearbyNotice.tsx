import { useEffect, useState } from "react";
import { Radio, X } from "lucide-react";

const DISMISS_KEY = "sonicdrop:nearby-notice:v1";

function readDismissed(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

export function NearbyNotice() {
  const [open, setOpen] = useState(() => !readDismissed());

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  function dismiss(): void {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* private mode — show once per session */
    }
    setOpen(false);
  }

  if (!open) return null;

  return (
    <div
      role="note"
      aria-labelledby="nearby-notice-title"
      data-testid="nearby-notice"
      className="glass fade-in mb-4 rounded-2xl border border-beacon/25 p-4"
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-beacon/15">
          <Radio className="h-4 w-4 text-beacon" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 id="nearby-notice-title" className="text-sm font-semibold text-ink">
            发送前，先留意周围环境
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            声音和二维码都是面对面近场传播，附近的设备也能接收到。如果发送私密内容，可以顺手加一个提取密码。
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" onClick={dismiss} className="btn-secondary px-3 py-1.5 text-xs">
              知道了
            </button>
            <span className="text-[11px] text-muted/70">只提示一次</span>
          </div>
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label="关闭提示"
          className="btn-ghost h-7 w-7 shrink-0 rounded-lg p-0"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
