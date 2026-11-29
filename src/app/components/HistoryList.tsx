import { Copy, Download, History, Trash2 } from "lucide-react";
import { useAppStore } from "../store";
import type { HistoryItem } from "../types";
import { formatBytes, formatRelativeTime, kindLabel, safeFileName } from "../util";
import { copyTextToClipboard } from "../useIncoming";
import { useObjectUrl } from "../useObjectUrl";
import { EmptyState, KindIcon } from "./ui";

function HistoryRow({ item }: { item: HistoryItem }) {
  const pushToast = useAppStore((state) => state.pushToast);
  const url = useObjectUrl(item.blob);

  const copy = async () => {
    if (item.text === undefined) return;
    const ok = await copyTextToClipboard(item.text);
    pushToast(ok ? "已复制历史文本" : "复制失败，请打开消息后手动复制", ok ? "success" : "error");
  };

  return (
    <li className="flex items-center gap-3 rounded-xl border border-white/6 bg-white/2 px-3 py-2.5">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/5 text-muted">
        <KindIcon kind={item.kind} className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-medium text-ink/90">{item.name}</p>
        <p className="mt-0.5 text-[11px] text-muted">
          {kindLabel(item.kind)} · {formatBytes(item.size)} · {formatRelativeTime(item.createdAt)}
        </p>
      </div>
      {item.kind === "text" ? (
        <button
          type="button"
          onClick={() => void copy()}
          className="btn-ghost h-8 w-8 shrink-0 rounded-lg p-0"
          aria-label={`复制 ${item.name}`}
          title="复制"
        >
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      ) : null}
      {url ? (
        <a
          href={url}
          download={safeFileName(item.name)}
          className="btn-ghost h-8 w-8 shrink-0 rounded-lg p-0"
          aria-label={`下载 ${item.name}`}
          title="下载"
        >
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      ) : null}
    </li>
  );
}

export function HistoryList() {
  const history = useAppStore((state) => state.history);
  const clearAllHistory = useAppStore((state) => state.clearAllHistory);
  const pushToast = useAppStore((state) => state.pushToast);

  const clear = async () => {
    await clearAllHistory();
    pushToast("已清空传输历史", "info");
  };

  return (
    <section aria-labelledby="history-heading" className="glass rounded-3xl p-4 md:p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 id="history-heading" className="flex items-center gap-2 text-sm font-semibold text-ink">
          <History className="h-4 w-4 text-beacon" aria-hidden="true" />
          传输历史
          <span className="text-[11px] font-normal text-muted">{history.length}/50</span>
        </h2>
        {history.length > 0 ? (
          <button
            type="button"
            onClick={() => void clear()}
            className="btn-ghost px-2.5 py-1.5 text-xs"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            清空
          </button>
        ) : null}
      </div>

      <div data-testid="history-list">
        {history.length === 0 ? (
          <EmptyState
            icon={<History className="h-5 w-5" aria-hidden="true" />}
            title="暂无传输记录"
            hint="接收成功的内容会保存在本机，最多 50 条 / 20 MB。"
          />
        ) : (
          <ul className="scroll-slim flex max-h-80 flex-col gap-2 overflow-y-auto">
            {history.map((item) => (
              <HistoryRow key={item.id} item={item} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
