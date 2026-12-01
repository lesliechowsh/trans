/**
 * Unified incoming payload & progress ingestion for Sound and QR receivers.
 *
 * Handles:
 *  - Multi-frame receiving progress cards
 *  - Encrypted envelopes (`needsPassphrase` -> inline password unlock card)
 *  - Verified plaintext envelopes & compact text frames -> display + local history
 *  - Opt-in clipboard auto-copy (strictly off by default)
 */

import * as engine from "./engine";
import { useAppStore } from "./store";
import type { DecodedPayload, ReceivedItem, TextSubkind, TransportKind } from "./types";
import { bytesToBlob, randomId } from "./util";

function incomingId(transport: TransportKind, msgId: number): string {
  return `rx-${transport}-${msgId}`;
}

/** Record live multi-frame reception progress. */
export function acceptIncomingProgress(
  transport: TransportKind,
  msgId: number,
  received: number,
  required: number,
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
      status: "receiving",
    });
    return;
  }

  store.addIncoming({
    id,
    msgId,
    transport,
    kind: "file",
    name: transport === "acoustic" ? "正在接收声音消息…" : "正在接收二维码消息…",
    mime: "application/octet-stream",
    size: 0,
    encrypted: false,
    locked: false,
    total: required,
    received,
    status: "receiving",
    createdAt: Date.now(),
  });
}

async function surfaceDecodedPayload(
  id: string,
  msgId: number,
  transport: TransportKind,
  payload: DecodedPayload,
  subkind?: TextSubkind,
): Promise<void> {
  const meta = payload.metadata;
  const displayName =
    meta.name ??
    (meta.kind === "text"
      ? "文字内容"
      : meta.kind === "image"
        ? "收到图片"
        : meta.kind === "bundle"
          ? `多文件 (${meta.fileCount ?? payload.files?.length ?? 0} 个)`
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
      return;
    } catch {
      /* clipboard permission may require a fresh user gesture */
    }
  }

  store.pushToast(`已收到：${displayName}`, "success");
}

/** Surface an already-decoded payload (e.g. compact acoustic text fast-path). */
export async function handleDecodedPayload(
  payload: DecodedPayload,
  transport: TransportKind,
  msgId: number,
): Promise<void> {
  const id = msgId > 0 ? incomingId(transport, msgId) : randomId(`rx-${transport}`);
  const subkind = payload.text !== undefined ? engine.classifyText(payload.text) : undefined;
  await surfaceDecodedPayload(id, msgId, transport, payload, subkind);
}

async function finalizeEnvelope(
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
  await surfaceDecodedPayload(id, msgId, transport, result.payload, result.subkind);
  return { ok: true };
}

/**
 * Ingest a completed v3 binary envelope from either Sound or QR RX.
 * Password-protected items land in a locked state for inline entry.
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
    const message = error instanceof Error ? error.message : "收到损坏的数据，已忽略。";
    store.pushToast(message, "error");
    return;
  }

  const { metadata, needsPassphrase, sha256 } = inspection;
  if (needsPassphrase) {
    const displayName =
      metadata.name ??
      (metadata.kind === "text"
        ? "加密文字"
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
    store.pushToast("收到加密内容，请输入提取密码", "info");
    return;
  }

  const unpacked = await finalizeEnvelope(id, msgId, transport, envelopeBytes);
  if (!unpacked.ok) {
    store.pushToast(unpacked.message, "error");
  }
}

/** Unlock a previously received password-protected item inline. */
export async function unlockEncryptedItem(
  id: string,
  passphrase: string,
): Promise<{ ok: true } | { ok: false; wrongPassphrase: boolean; message: string }> {
  const store = useAppStore.getState();
  const item = store.incoming.find((entry) => entry.id === id);
  if (!item || !item.rawEncrypted) {
    return { ok: false, wrongPassphrase: false, message: "未找到待解锁的内容。" };
  }
  return finalizeEnvelope(id, item.msgId, item.transport, item.rawEncrypted, passphrase);
}
