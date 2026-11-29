import { useCallback } from "react";
import { useAppStore } from "./store";
import type {
  HistoryItem,
  IncomingComplete,
  ReceivedItem,
  ReceivedManifest,
} from "./types";
import { bytesToBlob, decodeUtf8 } from "./util";

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function toReceivedItem(message: IncomingComplete): ReceivedItem {
  const { manifest, data } = message;
  const text = manifest.kind === "text" ? decodeUtf8(data) : undefined;
  const blob =
    manifest.kind === "text" ? undefined : bytesToBlob(data, manifest.mime || "application/octet-stream");
  return {
    id: String(manifest.msgId),
    msgId: manifest.msgId,
    kind: manifest.kind,
    name: manifest.name,
    mime: manifest.mime,
    size: manifest.size,
    total: Math.max(manifest.total, 1),
    received: Math.max(manifest.total, 1),
    status: "complete",
    createdAt: manifest.createdAt || Date.now(),
    text,
    blob,
    // Anything reaching this function has passed the assembler's SHA-256 gate.
    verified: true,
  };
}

export function historyItemFrom(item: ReceivedItem): HistoryItem {
  return {
    id: `${item.msgId}-${item.createdAt}`,
    kind: item.kind,
    name: item.name,
    mime: item.mime,
    size: item.size,
    createdAt: item.createdAt,
    text: item.text,
    blob: item.blob,
  };
}

/**
 * Store-level receive handlers, usable outside React (the always-on sound
 * receiver service). The hook form simply returns these stable functions.
 */
export function acceptManifest(manifest: ReceivedManifest): void {
  useAppStore.getState().addIncoming({
    id: String(manifest.msgId),
    msgId: manifest.msgId,
    kind: manifest.kind,
    name: manifest.name,
    mime: manifest.mime,
    size: manifest.size,
    total: manifest.total,
    received: 0,
    // A manifest is never proof of a finished message: even inline payloads
    // need the completion event after the hash check. Stay "receiving" until
    // `acceptComplete` upserts the item.
    status: "receiving",
    createdAt: manifest.createdAt || Date.now(),
  });
}

export function acceptProgress(progress: {
  msgId: number;
  received: number;
  total: number;
}): void {
  const state = useAppStore.getState();
  const existing = state.incoming.find((item) => item.id === String(progress.msgId));
  // `total` is 0 when symbols arrive before the manifest. Treating "unknown" as
  // 1 used to overwrite a correct total with 1 and render a permanent 100%.
  const total = progress.total > 0 ? progress.total : (existing?.total ?? 0);
  state.patchIncoming(String(progress.msgId), {
    // Encoding symbols can outnumber K before the decoder reaches full rank.
    received: total > 0 ? Math.min(progress.received, total) : progress.received,
    ...(total > 0 ? { total } : {}),
    status: "receiving",
  });
}

export async function acceptComplete(message: IncomingComplete): Promise<void> {
  const state = useAppStore.getState();
  const item = toReceivedItem(message);
  // Upsert, not patch: when every data chunk arrived before its manifest
  // (receiver joined mid-cycle), the assembler emits `complete` without a
  // preceding `manifest` event. addIncoming then creates the card.
  state.addIncoming(item);
  state.addHistory(historyItemFrom(item));

  if (item.kind === "text" && item.text !== undefined) {
    if (state.settings.autoCopy) {
      const copied = await copyTextToClipboard(item.text);
      state.pushToast(
        copied ? "已复制到剪贴板 · 粘贴前请确认内容" : "无法自动复制，请点击消息上的复制按钮",
        copied ? "info" : "error",
      );
    } else {
      state.pushToast("收到一条文本消息，点击消息上的复制按钮取用", "info");
    }
    return;
  }
  state.pushToast(item.kind === "image" ? "收到一张图片" : "收到一个文件", "info");
}

/**
 * Shared receive pipeline for both transports: manifests become cards,
 * progress updates them, completion stores history and auto-copies text.
 */
export function useIncomingFlow() {
  const handleManifest = useCallback((manifest: ReceivedManifest) => acceptManifest(manifest), []);
  const handleProgress = useCallback(
    (progress: { msgId: number; received: number; total: number }) => acceptProgress(progress),
    [],
  );
  const handleComplete = useCallback(
    (message: IncomingComplete) => acceptComplete(message),
    [],
  );

  return { handleManifest, handleProgress, handleComplete };
}
