import { useState } from "react";
import { CheckCircle2, Loader2, Radio, RefreshCw, XCircle, Zap } from "lucide-react";
import clsx from "clsx";
import { runLightLoopback, runSoundLoopback } from "../loopback-actions";
import { useAppStore } from "../store";
import type { Transport } from "../types";

export function LoopbackSelfTest({
  transport,
  buttonTestId,
  resultTestId,
  description,
}: {
  transport: Transport;
  buttonTestId: string;
  resultTestId: string;
  description: string;
}) {
  const report = useAppStore((state) => state.loopback[transport]);
  const running = useAppStore((state) => state.loopbackRunning[transport]);
  const [error, setError] = useState<string | null>(null);

  const run = transport === "sound" ? runSoundLoopback : runLightLoopback;
  const Icon = transport === "sound" ? Radio : Zap;

  const handleRun = async () => {
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const succeeded = report?.pass === true;
  const failed = Boolean(error) || (report ? !report.pass : false);
  const text = error
    ? `FAIL · ${error}`
    : report
      ? `${report.pass ? "PASS" : "FAIL"} · ${report.detail}`
      : "尚未运行";

  return (
    <div className="rounded-2xl border border-white/8 bg-white/2 p-3.5">
      <div className="flex items-start gap-3">
        <div
          className={clsx(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
            succeeded ? "bg-emerald-400/12 text-emerald-300" : "bg-white/5 text-muted",
          )}
        >
          <Icon className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-ink">
            {transport === "sound" ? "声音回环自检" : "光码回环自检"}
          </p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{description}</p>
        </div>
        <button
          type="button"
          data-testid={buttonTestId}
          onClick={() => void handleRun()}
          disabled={running}
          className="btn-secondary shrink-0 px-3 py-2 text-xs"
        >
          {running ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : report ? (
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {running ? "检测中…" : report ? "重新检测" : "运行自检"}
        </button>
      </div>

      <p
        data-testid={resultTestId}
        data-details={report ? JSON.stringify(report) : error ? JSON.stringify({ error }) : undefined}
        aria-live="polite"
        className={clsx(
          "mt-2.5 flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11px] leading-relaxed",
          succeeded && "bg-emerald-400/8 text-emerald-200",
          failed && "bg-rose-400/8 text-rose-200",
          !succeeded && !failed && "bg-white/4 text-muted",
        )}
      >
        {succeeded ? (
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : failed ? (
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : null}
        <span>{text}</span>
      </p>
    </div>
  );
}
