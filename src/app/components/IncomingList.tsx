import { Check, Copy, Download, Loader2, TriangleAlert } from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "../store";
import type { ReceivedItem } from "../types";
import { formatBytes, kindLabel, safeFileName } from "../util";
import { copyTextToClipboard } from "../useIncoming";
import { useObjectUrl } from "../useObjectUrl";
import { KindIcon, ProgressBar, StatusPill } from "./ui";

function IncomingCard({ item }: { item: ReceivedItem }) {
  const pushToast = useAppStore((state) => state.pushToast);
  const url = useObjectUrl(item.blob);
  const pct = item.total > 0 ? item.received / item.total : 0;

  const copy = async () => {
    if (item.text === undefined) return;
    const ok = await copyTextToClipboard(item.text);
    pushToast(ok ? "已复制到剪贴板" : "复制失败，请手动选择文本", ok ? "success" : "error");
  };

  return (
    <article
      data-testid="incoming-message"
      data-msg-id={item.msgId}
      className={clsx(
        "glass-soft fade-in rounded-2xl p-4",
        item.status === "complete" && "border-sonic/25",
      )}
    >
      <div className="flex items-start gap-3">
        <div
          className={clsx(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl",
            item.status === "complete"
              ? "bg-sonic/12 text-sonic"
              : "bg-beacon/12 text-beacon",
          )}
        >
          {item.status === "receiving" ? (
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
          ) : item.status === "error" ? (
            <TriangleAlert className="h-5 w-5 text-rose-300" aria-hidden="true" />
          ) : (
            <KindIcon kind={item.kind} className="h-5 w-5" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="min-w-0 truncate text-sm font-medium text-ink">{item.name}</p>
            <StatusPill tone={item.status === "complete" ? "ok" : item.status === "error" ? "warn" : "live"}>
              {item.status === "complete" ? "已完成" : item.status === "error" ? "出错" : "接收中"}
            </StatusPill>
          </div>
          <p className="mt-1 text-[11px] text-muted">
            {kindLabel(item.kind)} · {formatBytes(item.size)} · {item.received}/{Math.max(item.total, 1)} 包
          </p>
        </div>
        {item.kind === "text" && item.status === "complete" ? (
          <button
            type="button"
            onClick={() => void copy()}
            className="btn-ghost h-8 w-8 shrink-0 rounded-lg p-0"
            aria-label="复制文本"
            title="复制文本"
          >
            <Copy className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {item.status === "receiving" ? (
        <div className="mt-3">
          <ProgressBar
            value={item.received}
            max={Math.max(item.total, 1)}
            label={`${item.name} 接收进度`}
          />
          <p className="mt-1.5 text-right text-[11px] tabular text-muted">
            {Math.round(Math.min(1, pct) * 100)}%
          </p>
        </div>
      ) : null}

      {item.status === "complete" && item.kind === "text" && item.text !== undefined ? (
        <div className="mt-3">
          <pre className="scroll-slim max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-white/8 bg-[#050e1a]/80 p-3 text-[13px] leading-relaxed text-ink/95">
            {item.text}
          </pre>
          <p className="mt-1.5 flex items-center gap-1 text-[11px] text-emerald-300/80">
            <Check className="h-3 w-3" aria-hidden="true" />
            {item.verified ? "内容与发送端一致（SHA-256 已核对）" : "内容未核对，请谨慎使用"}
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted/70">
            来自近距离广播，任何在场设备都可能发出类似消息；粘贴使用前请确认内容。
          </p>
        </div>
      ) : null}

      {item.status === "complete" && item.kind === "image" && url ? (
        <div className="mt-3">
          <img
            src={url}
            alt={item.name}
            className="max-h-80 w-full rounded-xl border border-white/10 object-contain"
          />
          <a
            href={url}
            download={safeFileName(item.name)}
            className="btn-secondary mt-2 px-3 py-1.5 text-xs"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            保存图片
          </a>
        </div>
      ) : null}

      {item.status === "complete" && item.kind === "file" && url ? (
        <a
          href={url}
          download={safeFileName(item.name)}
          className="btn-secondary mt-3 px-3 py-2 text-xs"
        >
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          下载 {item.name}
        </a>
      ) : null}

      {item.status === "error" ? (
        <p className="mt-2 text-xs text-rose-300">{item.error ?? "接收失败，请继续等待重传。"}</p>
      ) : null}
    </article>
  );
}

export function IncomingList({ emptyHint }: { emptyHint?: string }) {
  const incoming = useAppStore((state) => state.incoming);

  if (incoming.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-white/10 px-5 py-8 text-center">
        <p className="text-sm text-ink/80">收到的消息会显示在这里</p>
        <p className="mt-1 text-xs text-muted">
          {emptyHint ?? "文本会自动复制，图片可预览，文件可下载。"}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3" aria-live="polite" aria-relevant="additions text">
      {incoming.map((item) => (
        <IncomingCard key={item.id} item={item} />
      ))}
    </div>
  );
}
