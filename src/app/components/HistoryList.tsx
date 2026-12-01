import { useState } from "react";
import { Check, Clock, Copy, Download, Trash2 } from "lucide-react";
import { useAppStore } from "../store";
import type { HistoryItem } from "../types";
import {
  extensionForMime,
  formatBytes,
  formatRelativeTime,
  kindLabel,
  safeFileName,
} from "../util";
import { EmptyState, KindIcon } from "./ui";

function HistoryRow({ item }: { item: HistoryItem }) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [copied, setCopied] = useState(false);

  const copyText = async () => {
    if (item.text === undefined) return;
    try {
      await navigator.clipboard?.writeText?.(item.text);
      setCopied(true);
      pushToast("已复制历史文本", "success");
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      pushToast("无法写入剪贴板", "error");
    }
  };

  const downloadBlob = () => {
    if (!item.blob) return;
    const url = URL.createObjectURL(item.blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = safeFileName(item.name || `sonicdrop.${extensionForMime(item.mime)}`);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-white/8 bg-[#050e1a]/55 px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/5 text-sonic">
          <KindIcon kind={item.kind} className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-ink">
            {item.kind === "text" && item.text ? item.text.slice(0, 60) : item.name}
          </p>
          <p className="mt-0.5 text-[11px] tabular text-muted">
            {item.transport === "optical" ? "光码" : "声波"} · {kindLabel(item.kind)} ·{" "}
            {formatBytes(item.size)} · {formatRelativeTime(item.createdAt)}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {item.kind === "text" && item.text !== undefined ? (
          <button
            type="button"
            onClick={() => void copyText()}
            className="btn-ghost h-8 px-2.5 text-xs"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {copied ? "已复制" : "复制"}
          </button>
        ) : null}
        {item.blob ? (
          <button
            type="button"
            onClick={downloadBlob}
            className="btn-ghost h-8 px-2.5 text-xs"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            保存
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function HistoryList() {
  const history = useAppStore((state) => state.history);
  const clearAllHistory = useAppStore((state) => state.clearAllHistory);
  const pushToast = useAppStore((state) => state.pushToast);

  const handleClear = async () => {
    await clearAllHistory();
    pushToast("已清空本地传输历史", "info");
  };

  return (
    <section
      data-testid="history-list"
      aria-label="本地历史记录"
      className="glass rounded-3xl p-4 md:p-5"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-ink">本地传输历史</h3>
          <p className="mt-0.5 text-[11px] text-muted">
            仅保存在本机 IndexedDB（最多 50 条 / 20 MB）
          </p>
        </div>
        {history.length > 0 ? (
          <button
            type="button"
            onClick={() => void handleClear()}
            className="btn-ghost px-2.5 py-1.5 text-xs text-rose-300 hover:bg-rose-400/10"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            清空
          </button>
        ) : null}
      </div>

      {history.length === 0 ? (
        <EmptyState
          icon={<Clock className="h-5 w-5" aria-hidden="true" />}
          title="暂无传输记录"
          hint="最多 50 条 / 20 MB，数据不上传服务器。"
        />
      ) : (
        <div className="flex flex-col gap-2">
          {history.map((item) => (
            <HistoryRow key={item.id} item={item} />
          ))}
        </div>
      )}
    </section>
  );
}
