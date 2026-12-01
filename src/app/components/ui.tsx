import type { ReactNode } from "react";
import { File, FileText, FolderArchive, Image as ImageIcon } from "lucide-react";
import clsx from "clsx";
import type { TransferKind } from "../types";
import { clamp } from "../util";

export function ProgressBar({
  value,
  max,
  label,
  className,
  tone = "sonic",
}: {
  value: number;
  max: number;
  label: string;
  className?: string;
  tone?: "sonic" | "beacon";
}) {
  const pct = max > 0 ? clamp(value / max, 0, 1) * 100 : 0;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.min(value, max)}
      className={clsx(
        "h-2 w-full overflow-hidden rounded-full bg-white/8 ring-1 ring-inset ring-white/5",
        className,
      )}
    >
      <div
        className={clsx(
          "h-full rounded-full transition-[width] duration-300 ease-out",
          tone === "sonic" ? "sonic-gradient" : "bg-beacon",
        )}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  testId,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      onClick={() => onChange(!checked)}
      className={clsx(
        "relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors",
        checked
          ? "border-sonic/60 bg-sonic/25"
          : "border-white/15 bg-white/8 hover:bg-white/12",
      )}
    >
      <span
        aria-hidden="true"
        className={clsx(
          "inline-block h-5 w-5 transform rounded-full shadow-lg transition-transform",
          checked ? "translate-x-6 bg-sonic" : "translate-x-1 bg-white/70",
        )}
      />
    </button>
  );
}

export function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3.5">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{title}</p>
        {description ? <p className="mt-0.5 text-xs leading-relaxed text-muted">{description}</p> : null}
      </div>
      {children}
    </div>
  );
}

export function KindIcon({ kind, className }: { kind: TransferKind; className?: string }) {
  const Icon =
    kind === "text"
      ? FileText
      : kind === "image"
        ? ImageIcon
        : kind === "bundle"
          ? FolderArchive
          : File;
  return <Icon className={className} aria-hidden="true" />;
}

export function EmptyState({
  icon,
  title,
  hint,
}: {
  icon: ReactNode;
  title: string;
  hint?: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-white/10 bg-white/2 px-6 py-10 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/5 text-muted">
        {icon}
      </div>
      <p className="text-sm font-medium text-ink/90">{title}</p>
      {hint ? <p className="max-w-xs text-xs leading-relaxed text-muted">{hint}</p> : null}
    </div>
  );
}

export function StatusPill({
  tone,
  children,
}: {
  tone: "live" | "ok" | "warn" | "idle";
  children: ReactNode;
}) {
  const tones: Record<"live" | "ok" | "warn" | "idle", string> = {
    live: "border-sonic/40 bg-sonic/12 text-sonic-soft",
    ok: "border-emerald-400/35 bg-emerald-400/10 text-emerald-200",
    warn: "border-amber-400/35 bg-amber-400/10 text-amber-200",
    idle: "border-white/12 bg-white/5 text-muted",
  };
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium tracking-wide",
        tones[tone],
      )}
    >
      {tone === "live" ? <span className="pulse-dot h-1.5 w-1.5 rounded-full bg-sonic" /> : null}
      {children}
    </span>
  );
}
