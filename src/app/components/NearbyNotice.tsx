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

/**
 * One-time, plain-language notice that sound and light are broadcast channels.
 * This is framed as a surroundings check ("make sure nobody is watching or
 * listening") rather than a warning about the data itself: the tool cannot know
 * what the user is sending, but the user can see who is around them.
 */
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
            发送前，先确认一下周围
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            声音和光码都是“当面广播”：附近的设备能听到这段声音，也能拍到这块屏幕。
            在安静的房间里，站在旁边的人同样可能收到你的内容。
          </p>
          <p className="mt-1.5 text-xs leading-relaxed text-muted">
            所以发送之前，请留意身边有没有人能看到屏幕或听到声音；收到消息时，也确认一下
            内容是不是你自己发起的，再决定要不要复制或打开。
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" onClick={dismiss} className="btn-secondary px-3 py-1.5 text-xs">
              我知道了
            </button>
            <span className="text-[11px] text-muted/70">这条提示只会出现一次</span>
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
