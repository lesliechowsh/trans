import { sha256Hex, utf8DecodeStrict, utf8Encode } from "./codec";
import { FLAG_MANIFEST, MAX_CHUNKS, PROTOCOL, parsePacket } from "./packet";
import type {
  IncomingMessage,
  IngestErrorReason,
  IngestEvent,
  Manifest,
  ParsedPacket,
} from "./types";

const INLINE_TEXT_LIMIT = 1000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Remember a bounded number of recently completed messages so that the sender's
 * repeating playback loop does not keep re-emitting `complete` for the same message.
 * Eviction is FIFO by completion order (a plain array, not Map iteration order).
 */
const COMPLETED_CACHE_LIMIT = 1024;

/**
 * Bound on concurrently buffered messages (states + pending). A hostile or
 * noisy broadcaster can mint valid msgIds indefinitely; without a cap every
 * one retains a sparse chunk array (~25 KB for 3185 chunks). Eight in-flight
 * messages is far above real use (a sender transmits one at a time) and caps
 * idle state at a few hundred KB.
 */
const MAX_ACTIVE_MESSAGES = 8;

interface AssemblingState {
  manifest: Manifest;
  /** chunks[seq] = payload, or undefined until received. */
  chunks: Array<Uint8Array | undefined>;
  received: number;
}

interface PendingState {
  /** Chunk count declared by data packets received before the manifest. */
  total: number;
  chunks: Array<Uint8Array | undefined>;
}

type ManifestValidation =
  | { ok: true; manifest: Manifest }
  | { ok: false; reason: "invalid-manifest" | "too-large" };

function errorEvent(msgId: number | null, reason: IngestErrorReason): IngestEvent {
  return { kind: "error", msgId, reason };
}

function chunkCountForSize(size: number): number {
  return size === 0 ? 0 : Math.ceil(size / PROTOCOL.maxPayload);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isU32(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0xffffffff
  );
}

function manifestsEqual(a: Manifest, b: Manifest): boolean {
  return (
    a.v === b.v &&
    a.msgId === b.msgId &&
    a.kind === b.kind &&
    a.name === b.name &&
    a.mime === b.mime &&
    a.size === b.size &&
    a.chunks === b.chunks &&
    a.sha256 === b.sha256 &&
    a.createdAt === b.createdAt &&
    a.text === b.text
  );
}

function validateManifest(payload: Uint8Array, headerMsgId: number): ManifestValidation {
  const invalid: ManifestValidation = { ok: false, reason: "invalid-manifest" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8DecodeStrict(payload)) as unknown;
  } catch {
    return invalid;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalid;
  }
  const obj = parsed as Record<string, unknown>;

  if (obj["v"] !== 1) return invalid;

  const msgId = obj["msgId"];
  if (!isU32(msgId) || msgId !== headerMsgId) return invalid;

  const kind = obj["kind"];
  if (kind !== "text" && kind !== "file" && kind !== "image") return invalid;

  const name = obj["name"];
  const mime = obj["mime"];
  if (typeof name !== "string" || typeof mime !== "string") return invalid;

  const size = obj["size"];
  if (!isNonNegativeSafeInteger(size)) return invalid;
  if (size > PROTOCOL.maxMessageBytes) return { ok: false, reason: "too-large" };

  const createdAt = obj["createdAt"];
  if (!isNonNegativeSafeInteger(createdAt)) return invalid;

  const sha256 = obj["sha256"];
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) return invalid;

  const chunks = obj["chunks"];
  if (!isNonNegativeSafeInteger(chunks)) return invalid;
  if (chunks > MAX_CHUNKS) return { ok: false, reason: "too-large" };

  const text = obj["text"];
  if (text !== undefined) {
    if (typeof text !== "string") return invalid;
    if (kind !== "text") return invalid;
    if (chunks !== 0) return invalid;
    if (size > INLINE_TEXT_LIMIT) return invalid;
    if (utf8Encode(text).length !== size) return invalid;
  } else {
    if (kind === "text" && chunks === 0) return invalid;
    if (chunks !== chunkCountForSize(size)) return invalid;
  }

  const manifest: Manifest = {
    v: 1,
    msgId,
    kind,
    name,
    mime,
    size,
    chunks,
    sha256,
    createdAt,
  };
  if (text !== undefined) manifest.text = text;
  return { ok: true, manifest };
}

function expectedChunkLength(manifest: Manifest, seq: number): number {
  if (seq === manifest.chunks - 1) {
    return manifest.size - (manifest.chunks - 1) * PROTOCOL.maxPayload;
  }
  return PROTOCOL.maxPayload;
}

/**
 * Reassembles protocol packets into messages.
 *
 * State is per msgId, so multiple messages may be in flight concurrently. Data that
 * arrives before its manifest is buffered against the packet's declared total and
 * merged when the manifest appears. A SHA-256 mismatch clears the chunks but keeps
 * the manifest, so a later retransmission can complete the message.
 */
export class IncomingAssembler {
  private readonly states = new Map<number, AssemblingState>();
  private readonly pending = new Map<number, PendingState>();
  private readonly completed = new Map<number, Manifest>();
  private readonly completedOrder: number[] = [];

  /** Number of incomplete messages currently buffered (including data-before-manifest). */
  get active(): number {
    return this.states.size + this.pending.size;
  }

  ingest(packetBytes: Uint8Array): IngestEvent | null {
    const packet = parsePacket(packetBytes);
    if (packet === null) return errorEvent(null, "bad-packet");

    if (packet.flags === FLAG_MANIFEST) {
      if (packet.total !== 0) return errorEvent(packet.msgId, "bad-packet");
      return this.ingestManifest(packet);
    }
    return this.ingestData(packet);
  }

  /** Missing chunk indices for a partially received message, in ascending order. */
  missing(msgId: number): number[] {
    const done = this.completed.get(msgId);
    if (done !== undefined) return [];

    const state = this.states.get(msgId);
    if (state !== undefined) {
      const result: number[] = [];
      for (let seq = 0; seq < state.manifest.chunks; seq++) {
        if (state.chunks[seq] === undefined) result.push(seq);
      }
      return result;
    }

    const pending = this.pending.get(msgId);
    if (pending !== undefined) {
      const result: number[] = [];
      for (let seq = 0; seq < pending.total; seq++) {
        if (pending.chunks[seq] === undefined) result.push(seq);
      }
      return result;
    }

    return [];
  }

  reset(): void {
    this.states.clear();
    this.pending.clear();
    this.completed.clear();
    this.completedOrder.length = 0;
  }

  private ingestData(packet: ParsedPacket): IngestEvent | null {
    const done = this.completed.get(packet.msgId);
    if (done !== undefined) {
      if (packet.total !== done.chunks || packet.seq >= done.chunks) {
        return errorEvent(packet.msgId, "bad-packet");
      }
      this.touchCompleted(packet.msgId);
      return { kind: "duplicate", msgId: packet.msgId, seq: packet.seq };
    }

    const state = this.states.get(packet.msgId);
    if (state !== undefined) return this.ingestStateData(state, packet);
    return this.ingestPendingData(packet);
  }

  private ingestPendingData(packet: ParsedPacket): IngestEvent | null {
    if (packet.total === 0) return errorEvent(packet.msgId, "bad-packet");
    if (packet.total > MAX_CHUNKS) return errorEvent(packet.msgId, "too-large");
    if (packet.seq >= packet.total) return errorEvent(packet.msgId, "bad-packet");

    const isLast = packet.seq === packet.total - 1;
    const lengthOk = isLast
      ? packet.payload.length > 0 && packet.payload.length <= PROTOCOL.maxPayload
      : packet.payload.length === PROTOCOL.maxPayload;
    if (!lengthOk) return errorEvent(packet.msgId, "bad-packet");

    let pending = this.pending.get(packet.msgId);
    if (pending === undefined) {
      this.ensureCapacity();
      pending = { total: packet.total, chunks: new Array(packet.total) };
      this.pending.set(packet.msgId, pending);
    } else if (pending.total !== packet.total) {
      return errorEvent(packet.msgId, "bad-packet");
    }

    if (pending.chunks[packet.seq] !== undefined) {
      return { kind: "duplicate", msgId: packet.msgId, seq: packet.seq };
    }
    pending.chunks[packet.seq] = packet.payload;
    return null;
  }

  private ingestStateData(
    state: AssemblingState,
    packet: ParsedPacket,
  ): IngestEvent | null {
    const manifest = state.manifest;
    if (packet.total !== manifest.chunks) {
      return errorEvent(packet.msgId, "bad-packet");
    }
    if (packet.seq >= manifest.chunks) {
      return errorEvent(packet.msgId, "bad-packet");
    }
    if (packet.payload.length !== expectedChunkLength(manifest, packet.seq)) {
      return errorEvent(packet.msgId, "bad-packet");
    }
    if (state.chunks[packet.seq] !== undefined) {
      return { kind: "duplicate", msgId: packet.msgId, seq: packet.seq };
    }

    state.chunks[packet.seq] = packet.payload;
    state.received++;
    if (state.received === manifest.chunks) return this.finalize(state);
    return {
      kind: "progress",
      msgId: packet.msgId,
      received: state.received,
      total: manifest.chunks,
    };
  }

  private ingestManifest(packet: ParsedPacket): IngestEvent | null {
    const validation = validateManifest(packet.payload, packet.msgId);
    if (!validation.ok) return errorEvent(packet.msgId, validation.reason);
    const manifest = validation.manifest;

    const done = this.completed.get(packet.msgId);
    if (done !== undefined) {
      this.touchCompleted(packet.msgId);
      return manifestsEqual(done, manifest)
        ? null
        : errorEvent(packet.msgId, "invalid-manifest");
    }

    const existing = this.states.get(packet.msgId);
    if (existing !== undefined) {
      return manifestsEqual(existing.manifest, manifest)
        ? null
        : errorEvent(packet.msgId, "invalid-manifest");
    }

    if (manifest.chunks === 0) {
      const stale = this.pending.get(packet.msgId);
      if (stale !== undefined) {
        this.pending.delete(packet.msgId);
        // Data packets announced a chunked message, but this manifest claims
        // inline/empty content. Inconsistent pair: reject rather than complete
        // and leak the buffered state.
        if (stale.total > 0) return errorEvent(packet.msgId, "bad-packet");
      }
      return this.completeWithoutChunks(manifest);
    }

    this.ensureCapacity();
    const state: AssemblingState = {
      manifest,
      chunks: new Array(manifest.chunks),
      received: 0,
    };
    this.states.set(packet.msgId, state);

    const pending = this.pending.get(packet.msgId);
    if (pending !== undefined) {
      this.pending.delete(packet.msgId);
      if (pending.total !== manifest.chunks) {
        this.states.delete(packet.msgId);
        return errorEvent(packet.msgId, "bad-packet");
      }
      for (let seq = 0; seq < manifest.chunks; seq++) {
        const chunk = pending.chunks[seq];
        if (chunk === undefined) continue;
        if (chunk.length !== expectedChunkLength(manifest, seq)) {
          this.states.delete(packet.msgId);
          return errorEvent(packet.msgId, "bad-packet");
        }
        state.chunks[seq] = chunk;
        state.received++;
      }
    }

    if (state.received === manifest.chunks) return this.finalize(state);
    return { kind: "manifest", manifest };
  }

  private completeWithoutChunks(manifest: Manifest): IngestEvent {
    // Inline text carries its content; empty files/images carry none.
    const data =
      manifest.text !== undefined ? utf8Encode(manifest.text) : new Uint8Array(0);
    if (data.length !== manifest.size) {
      return errorEvent(manifest.msgId, "invalid-manifest");
    }
    if (sha256Hex(data) !== manifest.sha256) {
      return errorEvent(manifest.msgId, "hash-mismatch");
    }
    this.rememberCompleted(manifest);
    const message: IncomingMessage = { manifest, data };
    return { kind: "complete", message };
  }

  private finalize(state: AssemblingState): IngestEvent {
    const manifest = state.manifest;
    let totalLength = 0;
    for (let seq = 0; seq < manifest.chunks; seq++) {
      const chunk = state.chunks[seq];
      if (chunk === undefined) {
        this.clearChunks(state);
        return errorEvent(manifest.msgId, "bad-packet");
      }
      totalLength += chunk.length;
    }
    if (totalLength !== manifest.size) {
      this.clearChunks(state);
      return errorEvent(manifest.msgId, "bad-packet");
    }

    const data = new Uint8Array(manifest.size);
    let offset = 0;
    for (let seq = 0; seq < manifest.chunks; seq++) {
      const chunk = state.chunks[seq]!;
      data.set(chunk, offset);
      offset += chunk.length;
    }

    if (sha256Hex(data) !== manifest.sha256) {
      this.clearChunks(state);
      return errorEvent(manifest.msgId, "hash-mismatch");
    }

    this.states.delete(manifest.msgId);
    this.rememberCompleted(manifest);
    const message: IncomingMessage = { manifest, data };
    return { kind: "complete", message };
  }

  private clearChunks(state: AssemblingState): void {
    state.chunks = new Array(state.manifest.chunks);
    state.received = 0;
  }

  /**
   * Evict the oldest buffered message when at capacity. Map iteration order is
   * insertion order, so this is a cheap FIFO (partial states first, then
   * data-before-manifest entries).
   */
  private ensureCapacity(): void {
    while (this.states.size + this.pending.size >= MAX_ACTIVE_MESSAGES) {
      const oldestState = this.states.keys().next();
      if (!oldestState.done) {
        this.states.delete(oldestState.value);
        continue;
      }
      const oldestPending = this.pending.keys().next();
      if (!oldestPending.done) {
        this.pending.delete(oldestPending.value);
        continue;
      }
      break;
    }
  }

  /** Move a still-looping completed message to the fresh end of the FIFO. */
  private touchCompleted(msgId: number): void {
    const manifest = this.completed.get(msgId);
    if (manifest === undefined) return;
    this.completed.delete(msgId);
    this.completed.set(msgId, manifest);
    const index = this.completedOrder.indexOf(msgId);
    if (index >= 0) this.completedOrder.splice(index, 1);
    this.completedOrder.push(msgId);
  }

  private rememberCompleted(manifest: Manifest): void {
    if (!this.completed.has(manifest.msgId)) {
      this.completed.set(manifest.msgId, manifest);
      this.completedOrder.push(manifest.msgId);
    } else {
      this.touchCompleted(manifest.msgId);
    }
    while (this.completedOrder.length > COMPLETED_CACHE_LIMIT) {
      const oldest = this.completedOrder.shift();
      if (oldest !== undefined) this.completed.delete(oldest);
    }
  }
}
