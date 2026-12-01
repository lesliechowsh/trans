import { useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderArchive,
  KeyRound,
  Loader2,
  Lock,
  Radio,
  Share2,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useAppStore } from "../store";
import type { DecodedFileEntry, ReceivedItem } from "../types";
import { unlockEncryptedItem } from "../useIncoming";
import { useObjectUrl } from "../useObjectUrl";
import {
  bytesToBlob,
  extensionForMime,
  formatBytes,
  isSafeHttpUrl,
  kindLabel,
  safeFileName,
  subkindLabel,
} from "../util";
import { EmptyState, KindIcon, ProgressBar, StatusPill } from "./ui";

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeFileName(filename);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function BundleFileRow({ entry }: { entry: DecodedFileEntry }) {
  const downloadEntry = () => {
    const blob = bytesToBlob(entry.data, entry.mime ?? "application/octet-stream");
    triggerDownload(blob, entry.name);
  };

  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-white/8 bg-[#050e1a]/60 px-2.5 py-1.5 text-xs">
      <span className="min-w-0 truncate text-ink/90">{entry.name}</span>
      <div className="flex shrink-0 items-center gap-2">
        <span className="text-[11px] tabular text-muted">{formatBytes(entry.data.byteLength)}</span>
        <button
          type="button"
          onClick={downloadEntry}
          className="btn-ghost h-7 px-2 text-[11px] text-sonic-soft"
        >
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          保存
        </button>
      </div>
    </div>
  );
}

function IncomingCard({ item }: { item: ReceivedItem }) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [copied, setCopied] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const imageUrl = useObjectUrl(item.kind === "image" ? item.blob : undefined);

  const copyText = async () => {
    if (item.text === undefined) return;
    try {
      await navigator.clipboard?.writeText?.(item.text);
      setCopied(true);
      pushToast("已复制到剪贴板", "success");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      pushToast("无法写入剪贴板，请手动选中复制", "error");
    }
  };

  const copyImage = async () => {
    if (!item.blob) return;
    try {
      if (typeof ClipboardItem === "function" && navigator.clipboard?.write) {
        const mime = item.blob.type || "image/png";
        await navigator.clipboard.write([new ClipboardItem({ [mime]: item.blob })]);
        setCopied(true);
        pushToast("图片已复制到剪贴板", "success");
        window.setTimeout(() => setCopied(false), 1800);
        return;
      }
    } catch {
      /* fallback below */
    }
    pushToast("当前浏览器不支持直接复制图片，请点击「保存」下载", "info");
  };

  const saveBlob = () => {
    if (!item.blob) return;
    const fallbackName = `sonicdrop.${extensionForMime(item.mime)}`;
    triggerDownload(item.blob, item.name || fallbackName);
  };

  const shareItem = async () => {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function") return;
    try {
      if (item.kind === "text" && item.text !== undefined) {
        await navigator.share({ title: item.name, text: item.text });
      } else if (item.blob) {
        const file = new File([item.blob], safeFileName(item.name), { type: item.mime });
        if (navigator.canShare?.({ files: [file] })) {
          await navigator.share({ title: item.name, files: [file] });
        } else {
          await navigator.share({ title: item.name });
        }
      }
    } catch {
      /* user cancelled share */
    }
  };

  const handleUnlock = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!passphrase) {
      setUnlockError("请输入解锁口令");
      return;
    }
    setUnlocking(true);
    setUnlockError(null);
    try {
      const res = await unlockEncryptedItem(item.id, passphrase);
      if (!res.ok) {
        setUnlockError(res.message);
      } else {
        setPassphrase("");
      }
    } finally {
      setUnlocking(false);
    }
  };

  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const safeUrl =
    item.kind === "text" && item.text && isSafeHttpUrl(item.text) ? item.text.trim() : null;
  const isOtp = item.kind === "text" && item.subkind === "otp" && item.text !== undefined;

  return (
    <article
      data-testid="incoming-message"
      className="rounded-2xl border border-white/10 bg-[#071526]/80 p-3.5 shadow-lg"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sonic/12 text-sonic">
            {item.locked ? (
              <Lock className="h-4 w-4 text-amber-300" aria-hidden="true" />
            ) : (
              <KindIcon kind={item.kind} className="h-4 w-4" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="truncate text-sm font-semibold text-ink">{item.name}</p>
              {item.subkind && item.subkind !== "text" ? (
                <span className="chip py-0.5 text-[10px] text-sonic-soft">
                  <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                  {subkindLabel(item.subkind)}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 text-[11px] tabular text-muted">
              {item.transport === "acoustic" ? "无声声波" : "高速光码"} · {kindLabel(item.kind)} ·{" "}
              {formatBytes(item.size)}
              {item.compression === "deflate" ? " · 已压缩" : ""}
              {item.encrypted ? " · AES-256-GCM" : ""}
            </p>
          </div>
        </div>

        <StatusPill
          tone={
            item.status === "complete"
              ? "ok"
              : item.status === "locked"
                ? "warn"
                : item.status === "error"
                  ? "warn"
                  : "live"
          }
        >
          {item.status === "complete"
            ? "已完成"
            : item.status === "locked"
              ? "待解锁"
              : item.status === "error"
                ? "出错"
                : "接收中"}
        </StatusPill>
      </div>

      {/* Receiving Progress */}
      {item.status === "receiving" ? (
        <div className="mt-3">
          <div className="flex items-center justify-between text-[11px] tabular text-muted">
            <span>
              已收 {item.received} / {item.total > 0 ? item.total : "—"} 块
            </span>
            <span>
              {item.total > 0 ? `${Math.min(99, Math.round((item.received / item.total) * 100))}%` : "等待清单…"}
            </span>
          </div>
          <ProgressBar
            className="mt-1.5"
            value={item.total > 0 ? item.received : 0}
            max={item.total > 0 ? item.total : 1}
            label="消息接收进度"
            tone={item.transport === "optical" ? "beacon" : "sonic"}
          />
        </div>
      ) : null}

      {/* Inline Passphrase Unlock Form */}
      {item.status === "locked" ? (
        <form onSubmit={(e) => void handleUnlock(e)} className="mt-3 space-y-2">
          <p className="text-xs leading-relaxed text-amber-200/90">
            此内容使用 AES-256-GCM 端到端加密，请输入发送端设置的口令解密。
          </p>
          <div className="flex gap-2">
            <input
              type="password"
              data-testid="unlock-passphrase-input"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="输入口令…"
              autoComplete="off"
              className="field h-10 flex-1 px-3 text-sm"
            />
            <button
              type="submit"
              data-testid="btn-unlock-item"
              disabled={unlocking}
              className="btn-primary h-10 px-4 text-xs"
            >
              {unlocking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              解锁
            </button>
          </div>
          {unlockError ? (
            <p data-testid="unlock-error" className="text-xs text-rose-300">
              {unlockError}
            </p>
          ) : null}
        </form>
      ) : null}

      {/* Completed Content Previews */}
      {item.status === "complete" ? (
        <div className="mt-3 space-y-3">
          {item.kind === "text" && item.text !== undefined ? (
            isOtp ? (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-sonic/30 bg-sonic/8 px-4 py-3">
                <span className="font-mono text-2xl font-bold tracking-[0.22em] text-sonic-soft">
                  {item.text.trim()}
                </span>
                <button
                  type="button"
                  onClick={() => void copyText()}
                  className="btn-primary h-9 px-3 text-xs"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? "已复制" : "复制验证码"}
                </button>
              </div>
            ) : (
              <pre className="scroll-slim max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-white/8 bg-[#040c17] p-3 font-mono text-xs leading-relaxed text-ink">
                {item.text}
              </pre>
            )
          ) : null}

          {item.kind === "image" && imageUrl ? (
            <div className="overflow-hidden rounded-xl border border-white/10 bg-black/40">
              <img
                src={imageUrl}
                alt={item.name}
                className="max-h-72 w-full object-contain"
              />
            </div>
          ) : null}

          {item.kind === "bundle" && item.files && item.files.length > 0 ? (
            <div className="space-y-1.5 rounded-xl border border-white/8 bg-[#040c17]/80 p-2.5">
              <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
                <FolderArchive className="h-3.5 w-3.5 text-sonic" aria-hidden="true" />
                包含 {item.files.length} 个文件（可单独保存或下载整包 ZIP）
              </p>
              <div className="max-h-44 space-y-1 overflow-auto scroll-slim">
                {item.files.map((entry) => (
                  <BundleFileRow key={entry.name} entry={entry} />
                ))}
              </div>
            </div>
          ) : null}

          {/* Action Row */}
          <div className="flex flex-wrap items-center gap-2">
            {item.kind === "text" && !isOtp ? (
              <button
                type="button"
                onClick={() => void copyText()}
                className="btn-primary h-9 px-3.5 text-xs"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {copied ? "已复制" : "复制文本"}
              </button>
            ) : null}

            {safeUrl ? (
              <a
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-secondary h-9 px-3.5 text-xs"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                打开链接
              </a>
            ) : null}

            {item.kind === "image" && item.blob ? (
              <button
                type="button"
                onClick={() => void copyImage()}
                className="btn-secondary h-9 px-3.5 text-xs"
              >
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                复制图片
              </button>
            ) : null}

            {item.blob ? (
              <button
                type="button"
                onClick={saveBlob}
                className="btn-primary h-9 px-3.5 text-xs"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {item.kind === "bundle" ? "下载 ZIP 整包" : "保存文件"}
              </button>
            ) : null}

            {canShare ? (
              <button
                type="button"
                onClick={() => void shareItem()}
                className="btn-secondary h-9 px-3 text-xs"
              >
                <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
                分享
              </button>
            ) : null}
          </div>

          {/* Integrity & Broadcast Honesty Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/6 pt-2 text-[11px] text-muted">
            <span className="inline-flex items-center gap-1 text-emerald-300/90">
              {item.verified ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  内容与发送端一致（SHA-256 已核对）
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  已解包
                </>
              )}
            </span>
            <span className="text-[10px] text-muted/75">
              任何在场设备都可能发出类似消息，请确认来源
            </span>
          </div>
        </div>
      ) : null}
    </article>
  );
}

export function IncomingList({ emptyHint }: { emptyHint?: string }) {
  const incoming = useAppStore((state) => state.incoming);

  if (incoming.length === 0) {
    return (
      <EmptyState
        icon={<Radio className="h-5 w-5" aria-hidden="true" />}
        title="暂未收到新消息"
        hint={emptyHint ?? "开启无声监听或对准发送端光码，收到后会在这里实时展示。"}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {incoming.map((item) => (
        <IncomingCard key={item.id} item={item} />
      ))}
    </div>
  );
}
