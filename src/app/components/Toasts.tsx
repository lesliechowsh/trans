import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "../store";

const ICONS = {
  success: CheckCircle2,
  error: AlertTriangle,
  info: Info,
} as const;

export function Toasts() {
  const toasts = useAppStore((state) => state.toasts);
  const removeToast = useAppStore((state) => state.removeToast);

  return (
    <div
      data-testid="toast-layer"
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed inset-x-0 bottom-24 z-[70] flex flex-col items-center gap-2 px-4 md:bottom-6"
    >
      {toasts.map((toast) => {
        const Icon = ICONS[toast.tone];
        return (
          <div
            key={toast.id}
            role="status"
            className={clsx(
              "toast-enter pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-2xl border px-3.5 py-3 text-sm shadow-2xl backdrop-blur-xl",
              toast.tone === "success" &&
                "border-emerald-400/30 bg-emerald-950/70 text-emerald-100",
              toast.tone === "error" && "border-rose-400/30 bg-rose-950/70 text-rose-100",
              toast.tone === "info" && "border-white/12 bg-[#0d1f36]/90 text-ink",
            )}
          >
            <Icon
              className={clsx(
                "mt-0.5 h-4 w-4 shrink-0",
                toast.tone === "success" && "text-emerald-300",
                toast.tone === "error" && "text-rose-300",
                toast.tone === "info" && "text-sonic",
              )}
              aria-hidden="true"
            />
            <p className="min-w-0 flex-1 leading-relaxed">{toast.message}</p>
            <button
              type="button"
              onClick={() => removeToast(toast.id)}
              aria-label="关闭提示"
              className="btn-ghost -mr-1 h-6 w-6 shrink-0 rounded-lg p-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
