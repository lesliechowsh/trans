/**
 * Unified incoming envelope & progress ingestion for both Ultrasonic and Optical receivers.
 *
 * Handles:
 *  - Multi-frame receiving progress cards
 *  - Encrypted v3 envelopes (`needsPassphrase` -> inline unlock card)
 *  - Plaintext v3 envelopes -> SHA-256 verified unpack + history persistence
 *  - Opt-in clipboard auto-copy (strictly off by default)
 */

import * as engine from "./engine";
import { useAppStore } from "./store";
import type { ReceivedItem, TransportKind } from "./types";
import { bytesToBlob, randomId } from "./util";

function incomingId(transport: TransportKind, msgId: number): string {
  return `rx-${transport}-${msgId}`;
}

/** Record live droplet reception progress for multi-frame transfers. */
export function acceptIncomingProgress(
  transport: TransportKind,
  msgId: number,
  received: number,
  required: number,
  totalBytes = 0,
): void {
  const store = useAppStore.getState();
  const id = incomingId(transport, msgId);
  const existing = store.incoming.find((item) => item.id === id);

  if (existing && (existing.status === "complete" || existing.status === "locked")) {
    return;
  }

  if (existing) {
    store.patchIncoming(id, {
      received: Math.max(existing.received, received),
      total: required > 0 ? required : existing.total,
      size: totalBytes > 0 ? totalBytes : existing.size,
      status: "receiving",
    });
    return;
  }

  store.addIncoming({
    id,
    msgId,
    transport,
    kind: "file",
    name: transport === "acoustic" ? `无声消息 #${msgId}` : `光码消息 #${msgId}`,
    mime: "application/octet-stream",
    size: totalBytes,
    originalBytes: totalBytes,
    compressedBytes: totalBytes,
    compression: "none",
    encrypted: false,
    locked: false,
    total: required,
    received,
    status: "receiving",
    createdAt: Date.now(),
  });
}

async function finalizeUnlockedPayload(
  id: string,
  msgId: number,
  transport: TransportKind,
  envelopeBytes: Uint8Array,
  passphrase?: string,
): Promise<{ ok: true } | { ok: false; wrongPassphrase: boolean; message: string }> {
  const result = await engine.unpackIncomingEnvelope(envelopeBytes, passphrase);
  if (!result.ok) {
    return result;
  }

  const { payload, subkind } = result;
  const meta = payload.metadata;
  const displayName =
    meta.name ??
    (meta.kind === "text"
      ? "剪贴板文本"
      : meta.kind === "image"
        ? "收到图片"
        : meta.kind === "bundle"
          ? `多文件打包 (${meta.fileCount ?? payload.files?.length ?? 0} 个文件)`
          : "收到文件");
  const mime = meta.mime ?? (meta.kind === "text" ? "text/plain" : "application/octet-stream");
  const blob = meta.kind === "text" ? undefined : bytesToBlob(payload.data, mime);

  const item: ReceivedItem = {
    id,
    msgId,
    transport,
    kind: meta.kind,
    name: displayName,
    mime,
    size: meta.originalBytes,
    originalBytes: meta.originalBytes,
    compressedBytes: meta.compressedBytes,
    compression: meta.compression,
    encrypted: meta.encrypted,
    locked: false,
    total: 1,
    received: 1,
    status: "complete",
    createdAt: meta.createdAt || Date.now(),
    sha256: payload.sha256,
    verified: true,
    text: payload.text,
    subkind,
    blob,
    files: payload.files,
  };

  const store = useAppStore.getState();
  store.addIncoming(item);
  store.addHistory({
    id: `${id}-${payload.sha256.slice(0, 10)}`,
    kind: meta.kind,
    name: displayName,
    mime,
    size: meta.originalBytes,
    createdAt: item.createdAt,
    text: payload.text,
    blob,
    fileCount: meta.fileCount ?? payload.files?.length,
    sha256: payload.sha256,
    transport,
  });

  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      navigator.vibrate(40);
    } catch {
      /* ignore */
    }
  }

  if (meta.kind === "text" && payload.text !== undefined && store.settings.autoCopy) {
    try {
      await navigator.clipboard?.writeText?.(payload.text);
      store.pushToast("已收到并自动复制到剪贴板", "success");
      return { ok: true };
    } catch {
      /* clipboard permission may require a fresh user gesture */
    }
  }

  store.pushToast(`已收到：${displayName}`, "success");
  return { ok: true };
}

/**
 * Ingest a completed v3 binary envelope from either Ultrasonic or Optical RX.
 * Encrypted envelopes land in a locked state for inline passphrase entry.
 */
export async function handleCompletedEnvelope(
  envelopeBytes: Uint8Array,
  transport: TransportKind,
  msgId: number,
): Promise<void> {
  const store = useAppStore.getState();
  const id = msgId > 0 ? incomingId(transport, msgId) : randomId(`rx-${transport}`);

  let inspection;
  try {
    inspection = engine.inspectIncomingEnvelope(envelopeBytes);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "收到损坏的数据包，已忽略。";
    store.pushToast(message, "error");
    return;
  }

  const { metadata, needsPassphrase, sha256 } = inspection;
  if (needsPassphrase) {
    const displayName =
      metadata.name ??
      (metadata.kind === "text"
        ? "加密文本"
        : metadata.kind === "bundle"
          ? `加密多文件 (${metadata.fileCount ?? 0} 个)`
          : "加密文件");

    store.addIncoming({
      id,
      msgId,
      transport,
      kind: metadata.kind,
      name: displayName,
      mime: metadata.mime ?? "application/octet-stream",
      size: metadata.originalBytes,
      originalBytes: metadata.originalBytes,
      compressedBytes: metadata.compressedBytes,
      compression: metadata.compression,
      encrypted: true,
      locked: true,
      rawEncrypted: envelopeBytes.slice(),
      total: 1,
      received: 1,
      status: "locked",
      createdAt: metadata.createdAt || Date.now(),
      sha256,
      verified: false,
    });
    store.pushToast("收到加密内容，请输入口令解锁", "info");
    return;
  }

  const unpacked = await finalizeUnlockedPayload(id, msgId, transport, envelopeBytes);
  if (!unpacked.ok) {
    store.pushToast(unpacked.message, "error");
  }
}

/** Unlock a previously received encrypted incoming item inline. */
export async function unlockEncryptedItem(
  id: string,
  passphrase: string,
): Promise<{ ok: true } | { ok: false; wrongPassphrase: boolean; message: string }> {
  const store = useAppStore.getState();
  const item = store.incoming.find((entry) => entry.id === id);
  if (!item || !item.rawEncrypted) {
    return { ok: false, wrongPassphrase: false, message: "未找到待解锁的加密数据。" };
  }
  return finalizeUnlockedPayload(id, item.msgId, item.transport, item.rawEncrypted, passphrase);
}
