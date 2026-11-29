/**
 * RFC 6330 (RaptorQ) fountain link layer.
 *
 * The sender turns the whole message into source + repair symbols. The
 * receiver only needs any K symbols to reconstruct the message, where K is the
 * number of source symbols. This removes the old failure mode where one
 * frequency notch killed the same packet on every repeat and the transfer sat
 * at "1/3 received" forever.
 *
 * Wire packet (20-byte header + payload, max 1337 bytes):
 *   0..2   "SD"
 *   2      version = 2
 *   3      type: 1 = manifest, 2 = fountain symbol
 *   4..8   msgId (u32 BE)
 *   8..12  transferLength (u32 BE)
 *   12..14 mtu (u16 BE; 0 for manifest)
 *   14..16 payloadLen (u16 BE)
 *   16..20 CRC32 over bytes [0,16) + payload
 */
import CRC32 from "crc-32";
import { sha256Hex, utf8Encode } from "../protocol/codec";
import { PROTOCOL } from "../protocol/packet";
import type { IngestEvent, Manifest } from "../protocol/types";
import type { Decoder as RaptorQDecoder } from "raptorq";
import { Decoder, Encoder, ensureRaptorQ } from "./raptorq";

export const FOUNTAIN_VERSION = 2;
export const FOUNTAIN_TYPE_MANIFEST = 1;
export const FOUNTAIN_TYPE_SYMBOL = 2;
/**
 * RaptorQ adds a 4-byte payload ID to every encoding packet, and rounds the
 * source-symbol size down to an 8-byte multiple. 1313 would be rounded to 1312
 * internally while `sourceSymbols` kept dividing by 1313, so the advertised K
 * was one short for ~79% of message sizes and the progress bar could show
 * 100% while the message was still incomplete. Declaring the rounded size
 * keeps `K = ceil(size / mtu)` exactly equal to the real requirement.
 */
export const FOUNTAIN_MTU = Math.floor((PROTOCOL.maxPayload - 4) / 8) * 8; // 1312
/** RaptorQ panics (`unreachable`) for a packet size below its alignment. */
const MIN_FOUNTAIN_MTU = 64;
const MAX_SYMBOLS = 0xffff;
const MAX_REPAIR = 512;
const INLINE_TEXT_LIMIT = 1000;
/** Bounded like the v1 assembler: a broadcast attacker can mint msgIds freely. */
const MAX_ACTIVE_MESSAGES = 8;
const COMPLETED_CACHE_LIMIT = 1024;

function writeU16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function isU32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface FountainPacket {
  msgId: number;
  type: "manifest" | "symbol";
  transferLength: number;
  mtu: number;
  payload: Uint8Array;
}

export function buildFountainPacket(p: {
  msgId: number;
  type: "manifest" | "symbol";
  transferLength: number;
  mtu: number;
  payload: Uint8Array;
}): Uint8Array {
  if (p.payload.length > PROTOCOL.maxPayload) {
    throw new RangeError(`payload ${p.payload.length} > ${PROTOCOL.maxPayload}`);
  }
  if (!isU32(p.msgId) || p.msgId === 0) throw new RangeError("msgId must be a non-zero u32");
  if (!isU32(p.transferLength)) throw new RangeError("transferLength must be a u32");
  if (!Number.isInteger(p.mtu) || p.mtu < 0 || p.mtu > 0xffff) {
    throw new RangeError("mtu must be a u16");
  }
  const out = new Uint8Array(PROTOCOL.headerSize + p.payload.length);
  out[0] = 0x53; // "S"
  out[1] = 0x44; // "D"
  out[2] = FOUNTAIN_VERSION;
  out[3] = p.type === "manifest" ? FOUNTAIN_TYPE_MANIFEST : FOUNTAIN_TYPE_SYMBOL;
  writeU32(out, 4, p.msgId);
  writeU32(out, 8, p.transferLength);
  writeU16(out, 12, p.mtu);
  writeU16(out, 14, p.payload.length);
  const crc = CRC32.buf(p.payload, CRC32.buf(out.subarray(0, 16))) >>> 0;
  writeU32(out, 16, crc);
  out.set(p.payload, PROTOCOL.headerSize);
  return out;
}

/** Parse a v2 fountain packet. Accepts exact packets and PHY zero-padded frames. */
export function parseFountainPacket(bytes: Uint8Array): FountainPacket | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length < PROTOCOL.headerSize || bytes.length > 1337) return null;
  if (bytes[0] !== 0x53 || bytes[1] !== 0x44) return null;
  if (bytes[2] !== FOUNTAIN_VERSION) return null;
  const typeByte = bytes[3]!;
  if (typeByte !== FOUNTAIN_TYPE_MANIFEST && typeByte !== FOUNTAIN_TYPE_SYMBOL) return null;
  const msgId = readU32(bytes, 4);
  if (msgId === 0) return null;
  const transferLength = readU32(bytes, 8);
  const mtu = readU16(bytes, 12);
  const payloadLen = readU16(bytes, 14);
  if (payloadLen > PROTOCOL.maxPayload) return null;
  const end = PROTOCOL.headerSize + payloadLen;
  if (end > bytes.length) return null;
  for (let i = end; i < bytes.length; i++) if (bytes[i] !== 0) return null;
  const storedCrc = readU32(bytes, 16);
  const computedCrc =
    CRC32.buf(bytes.subarray(PROTOCOL.headerSize, end), CRC32.buf(bytes.subarray(0, 16))) >>> 0;
  if (storedCrc !== computedCrc) return null;
  return {
    msgId,
    type: typeByte === FOUNTAIN_TYPE_MANIFEST ? "manifest" : "symbol",
    transferLength,
    mtu,
    payload: bytes.slice(PROTOCOL.headerSize, end),
  };
}

function randomNonZeroMsgId(): number {
  const crypto = globalThis.crypto;
  if (crypto && typeof crypto.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    for (let i = 0; i < 8; i++) {
      crypto.getRandomValues(buf);
      if (buf[0] !== 0) return buf[0]!;
    }
  }
  return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
}

function resolveMsgId(value: number | undefined): number {
  if (value === undefined) return randomNonZeroMsgId();
  if (!isU32(value) || value === 0) throw new RangeError("msgId must be a non-zero u32");
  return value;
}

function resolveCreatedAt(value: number | undefined): number {
  if (value === undefined) return Date.now();
  if (!isNonNegativeSafeInteger(value)) throw new RangeError("createdAt must be non-negative");
  return value;
}

function encodeManifest(manifest: Manifest): Uint8Array {
  const bytes = utf8Encode(JSON.stringify(manifest));
  if (bytes.length > PROTOCOL.maxPayload) {
    throw new RangeError(`manifest payload ${bytes.length} > ${PROTOCOL.maxPayload}`);
  }
  return bytes;
}

function manifestPacket(manifest: Manifest): Uint8Array {
  return buildFountainPacket({
    msgId: manifest.msgId,
    type: "manifest",
    transferLength: manifest.fountain?.transferLength ?? manifest.size,
    mtu: manifest.fountain?.mtu ?? 0,
    payload: encodeManifest(manifest),
  });
}

export interface FountainTextOptions {
  name?: string;
  msgId?: number;
  createdAt?: number;
}

export interface FountainBytesMeta {
  name: string;
  mime: string;
  msgId?: number;
  createdAt?: number;
}

/** Ensure a message manifest's OTI is always internally consistent. */
function manifestFor(
  base: Omit<Manifest, "v" | "chunks" | "fountain">,
  fountain: { transferLength: number; mtu: number; symbols: number; sourceSymbols: number },
  text?: string,
): Manifest {
  const manifest: Manifest = {
    ...base,
    v: 2,
    chunks: fountain.symbols,
    fountain,
  };
  if (text !== undefined) manifest.text = text;
  return manifest;
}

/**
 * Outgoing RFC6330 message: manifest + encoded symbols, with the same surface
 * as the legacy `OutgoingMessage` so the app can switch transports without
 * knowing which link layer is in use.
 */
export class FountainMessage {
  readonly manifest: Manifest;
  private readonly manifestBytes: Uint8Array;
  private readonly symbols: Uint8Array[];

  private constructor(manifest: Manifest, manifestBytes: Uint8Array, symbols: Uint8Array[]) {
    this.manifest = manifest;
    this.manifestBytes = manifestBytes;
    this.symbols = symbols;
  }

  static async fromText(text: string, opts: FountainTextOptions = {}): Promise<FountainMessage> {
    if (typeof text !== "string") throw new TypeError("text must be a string");
    const bytes = utf8Encode(text);
    if (bytes.length > PROTOCOL.maxMessageBytes) {
      throw new RangeError(`text is ${bytes.length} bytes; max ${PROTOCOL.maxMessageBytes}`);
    }
    const msgId = resolveMsgId(opts.msgId);
    const createdAt = resolveCreatedAt(opts.createdAt);
    const name = opts.name ?? "clipboard.txt";
    const base = {
      msgId,
      kind: "text" as const,
      name,
      mime: "text/plain",
      size: bytes.length,
      sha256: sha256Hex(bytes),
      createdAt,
    };

    if (bytes.length <= INLINE_TEXT_LIMIT) {
      const inline = manifestFor(
        base,
        { transferLength: bytes.length, mtu: 0, symbols: 0, sourceSymbols: 0 },
        text,
      );
      try {
        const packet = manifestPacket(inline);
        encodeManifest(inline);
        return new FountainMessage(inline, packet, []);
      } catch {
        /* JSON escaping made it too large; fall through to fountain symbols. */
      }
    }

    return FountainMessage.create(base, bytes);
  }

  static async fromBytes(
    kind: "file" | "image",
    data: Uint8Array,
    meta: FountainBytesMeta,
  ): Promise<FountainMessage> {
    if (!(data instanceof Uint8Array)) throw new TypeError("data must be a Uint8Array");
    if (data.length > PROTOCOL.maxMessageBytes) {
      throw new RangeError(`content ${data.length} bytes; max ${PROTOCOL.maxMessageBytes}`);
    }
    const base = {
      msgId: resolveMsgId(meta.msgId),
      kind,
      name: meta.name,
      mime: meta.mime,
      size: data.length,
      sha256: sha256Hex(data),
      createdAt: resolveCreatedAt(meta.createdAt),
    };
    return FountainMessage.create(base, data);
  }

  private static create(
    base: Omit<Manifest, "v" | "chunks" | "fountain">,
    data: Uint8Array,
  ): FountainMessage {
    if (data.length === 0) {
      const empty = manifestFor(base, {
        transferLength: 0,
        mtu: 0,
        symbols: 0,
        sourceSymbols: 0,
      });
      return new FountainMessage(empty, manifestPacket(empty), []);
    }

    ensureRaptorQ();
    const sourceSymbols = Math.ceil(data.length / FOUNTAIN_MTU);
    const encoder = Encoder.with_defaults(data, FOUNTAIN_MTU);
    let encoded: Uint8Array[];
    try {
      // 100% repair overhead (capped) means a deterministic bad frequency bin
      // cannot keep one source symbol missing forever.
      const repair = Math.max(8, Math.min(MAX_REPAIR, sourceSymbols));
      encoded = encoder.encode(repair);
    } finally {
      encoder.free();
    }

    if (encoded.length === 0 || encoded.length > MAX_SYMBOLS) {
      throw new RangeError(`RaptorQ produced ${encoded.length} symbols`);
    }
    const symbols = encoded.map((packet) => {
      if (packet.length > PROTOCOL.maxPayload) {
        throw new RangeError(`RaptorQ symbol ${packet.length} > ${PROTOCOL.maxPayload}`);
      }
      return buildFountainPacket({
        msgId: base.msgId,
        type: "symbol",
        transferLength: data.length,
        mtu: FOUNTAIN_MTU,
        payload: packet,
      });
    });
    const manifest = manifestFor(base, {
      transferLength: data.length,
      mtu: FOUNTAIN_MTU,
      symbols: symbols.length,
      sourceSymbols,
    });
    return new FountainMessage(manifest, manifestPacket(manifest), symbols);
  }

  packets(): Uint8Array[] {
    return [this.manifestBytes, ...this.symbols];
  }

  schedule(opts: { repeatManifestEvery?: number } = {}): Uint8Array[] {
    const every = opts.repeatManifestEvery ?? 4;
    if (!Number.isInteger(every) || every < 1 || every > 0xffff) {
      throw new RangeError("repeatManifestEvery must be an integer in [1, 65535]");
    }
    const order: Uint8Array[] = [this.manifestBytes];
    for (let i = 0; i < this.symbols.length; i++) {
      order.push(this.symbols[i]!);
      const isLast = i === this.symbols.length - 1;
      if (!isLast && (i + 1) % every === 0) order.push(this.manifestBytes);
    }
    return order;
  }
}

interface State {
  manifest?: Manifest;
  decoder?: RaptorQDecoder;
  transferLength: number;
  mtu: number;
  received: Set<string>;
  data?: Uint8Array;
}

function validateFountainManifest(payload: Uint8Array, headerMsgId: number): Manifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (o["v"] !== 2 || o["msgId"] !== headerMsgId) return null;
  if (o["kind"] !== "text" && o["kind"] !== "file" && o["kind"] !== "image") return null;
  if (typeof o["name"] !== "string" || typeof o["mime"] !== "string") return null;
  const size = o["size"];
  if (!isNonNegativeSafeInteger(size) || size > PROTOCOL.maxMessageBytes) return null;
  if (!isNonNegativeSafeInteger(o["createdAt"])) return null;
  if (typeof o["sha256"] !== "string" || !/^[0-9a-f]{64}$/.test(o["sha256"])) return null;
  const f = o["fountain"] as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object") return null;
  const transferLength = f["transferLength"];
  const mtu = f["mtu"];
  const symbols = f["symbols"];
  const sourceSymbols = f["sourceSymbols"];
  if (!isNonNegativeSafeInteger(transferLength) || transferLength > PROTOCOL.maxMessageBytes) {
    return null;
  }
  if (!Number.isInteger(mtu) || (mtu as number) < 0 || (mtu as number) > FOUNTAIN_MTU) return null;
  if (!Number.isInteger(symbols) || (symbols as number) < 0 || (symbols as number) > MAX_SYMBOLS) {
    return null;
  }
  if (
    !Number.isInteger(sourceSymbols) ||
    (sourceSymbols as number) < 0 ||
    (sourceSymbols as number) > (symbols as number)
  ) {
    return null;
  }
  const text = o["text"];
  if (text !== undefined) {
    if (o["kind"] !== "text" || typeof text !== "string") return null;
    if (size > INLINE_TEXT_LIMIT || utf8Encode(text).length !== size) return null;
    if (transferLength !== size || symbols !== 0 || mtu !== 0 || sourceSymbols !== 0) return null;
  } else if (size === 0) {
    if (transferLength !== 0 || symbols !== 0 || sourceSymbols !== 0) return null;
  } else {
    if (
      transferLength !== size ||
      (symbols as number) < 1 ||
      (mtu as number) < MIN_FOUNTAIN_MTU ||
      (sourceSymbols as number) < 1
    ) {
      return null;
    }
  }
  if (o["chunks"] !== symbols) return null;

  const manifest: Manifest = {
    v: 2,
    msgId: headerMsgId,
    kind: o["kind"],
    name: o["name"],
    mime: o["mime"],
    size,
    chunks: symbols as number,
    sha256: o["sha256"],
    createdAt: o["createdAt"],
    fountain: {
      transferLength,
      mtu: mtu as number,
      symbols: symbols as number,
      sourceSymbols: sourceSymbols as number,
    },
  };
  if (text !== undefined) manifest.text = text;
  return manifest;
}

/** Reassembles v2 fountain messages. Synchronous; wasm is initialized lazily. */
export class FountainAssembler {
  private readonly states = new Map<number, State>();
  private readonly completed = new Map<number, Manifest>();

  get active(): number {
    return this.states.size;
  }

  reset(): void {
    for (const state of this.states.values()) state.decoder?.free();
    this.states.clear();
    this.completed.clear();
  }

  ingest(packetBytes: Uint8Array): IngestEvent | null {
    const packet = parseFountainPacket(packetBytes);
    if (!packet) return { kind: "error", msgId: null, reason: "bad-packet" };
    if (this.completed.has(packet.msgId)) {
      return { kind: "duplicate", msgId: packet.msgId, seq: 0 };
    }
    return packet.type === "manifest"
      ? this.ingestManifest(packet)
      : this.ingestSymbol(packet);
  }

  private stateFor(msgId: number, transferLength: number, mtu: number): State | null {
    if (transferLength <= 0 || transferLength > PROTOCOL.maxMessageBytes) return null;
    // Below MIN_FOUNTAIN_MTU raptorq panics inside wasm; above MTU it would
    // silently truncate. Both are attacker-controlled, so pin the range here.
    if (!Number.isInteger(mtu) || mtu < MIN_FOUNTAIN_MTU || mtu > FOUNTAIN_MTU) return null;
    const existing = this.states.get(msgId);
    if (existing) {
      // Contract: a header that disagrees with the one already held for this
      // msgId is rejected, not silently re-interpreted. Bounded state
      // (MAX_ACTIVE_MESSAGES) is what keeps that from becoming a leak.
      if (existing.transferLength !== transferLength || existing.mtu !== mtu) return null;
      return existing;
    }
    const state: State = { transferLength, mtu, received: new Set() };
    this.states.set(msgId, state);
    this.evictOverflow();
    return this.states.get(msgId) ?? null;
  }

  /** Bounded LRU-ish eviction: oldest live message is dropped first. */
  private evictOverflow(): void {
    while (this.states.size > MAX_ACTIVE_MESSAGES) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      const victim = this.states.get(oldest);
      victim?.decoder?.free();
      this.states.delete(oldest);
    }
  }

  private rememberCompleted(msgId: number, manifest: Manifest): void {
    this.completed.set(msgId, manifest);
    while (this.completed.size > COMPLETED_CACHE_LIMIT) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
  }

  private ingestSymbol(packet: FountainPacket): IngestEvent | null {
    // A symbol whose payload is not exactly mtu + 4 bytes cannot belong to a
    // RaptorQ decoder of this shape; feeding it panics wasm and kills this
    // msgId for good.
    if (packet.payload.length !== packet.mtu + 4) {
      return { kind: "error", msgId: packet.msgId, reason: "bad-packet" };
    }
    const state = this.stateFor(packet.msgId, packet.transferLength, packet.mtu);
    if (!state) return { kind: "error", msgId: packet.msgId, reason: "bad-packet" };
    if (!state.decoder) {
      ensureRaptorQ();
      try {
        state.decoder = Decoder.with_defaults(BigInt(state.transferLength), state.mtu);
      } catch {
        // RaptorQ refused this geometry. Drop the half-built state and keep the
        // decoder path usable for the next, well-formed packet.
        /* c8 ignore next 3 -- defensive: raptorq throws for geometries that the
           validation above already rejects; kept as a belt-and-braces guard. */
        state.decoder = undefined;
        return { kind: "error", msgId: packet.msgId, reason: "bad-packet" };
      }
    }
    const key = Array.from(packet.payload.subarray(0, 12)).join(",");
    state.received.add(key);
    try {
      const decoded = state.decoder.decode(packet.payload);
      if (decoded) state.data = decoded;
    } catch {
      return { kind: "error", msgId: packet.msgId, reason: "bad-packet" };
    }
    if (state.data && state.manifest) {
      const complete = this.finish(packet.msgId, state, state.manifest);
      if (complete) return complete;
    }
    return {
      kind: "progress",
      msgId: packet.msgId,
      received: state.received.size,
      // K source symbols are enough to reconstruct; the manifest's `symbols`
      // also counts repair symbols, which would make a progress bar stall
      // around 50% right before completion.
      total: state.manifest?.fountain?.sourceSymbols ?? 0,
    };
  }

  private ingestManifest(packet: FountainPacket): IngestEvent | null {
    const manifest = validateFountainManifest(packet.payload, packet.msgId);
    if (!manifest) return { kind: "error", msgId: packet.msgId, reason: "invalid-manifest" };
    if (manifest.fountain!.transferLength !== packet.transferLength) {
      return { kind: "error", msgId: packet.msgId, reason: "invalid-manifest" };
    }
    if (manifest.fountain!.mtu !== packet.mtu) {
      return { kind: "error", msgId: packet.msgId, reason: "invalid-manifest" };
    }

    if (manifest.text !== undefined) {
      const data = utf8Encode(manifest.text);
      return this.completeNow(manifest, data);
    }
    if (manifest.size === 0) {
      return this.completeNow(manifest, new Uint8Array(0));
    }

    const state = this.stateFor(packet.msgId, packet.transferLength, packet.mtu);
    if (!state) return { kind: "error", msgId: packet.msgId, reason: "invalid-manifest" };
    state.manifest = manifest;
    if (state.data) {
      const complete = this.finish(packet.msgId, state, manifest);
      if (complete) return complete;
    }
    return { kind: "manifest", manifest };
  }

  private finish(msgId: number, state: State, manifest: Manifest): IngestEvent | null {
    const data = state.data;
    if (!data || data.length !== manifest.size) {
      return { kind: "error", msgId, reason: "invalid-manifest" };
    }
    if (sha256Hex(data) !== manifest.sha256) {
      state.decoder?.free();
      state.decoder = undefined;
      state.data = undefined;
      state.received.clear();
      return { kind: "error", msgId, reason: "hash-mismatch" };
    }
    state.decoder?.free();
    this.states.delete(msgId);
    this.rememberCompleted(msgId, manifest);
    return { kind: "complete", message: { manifest, data } };
  }

  /**
   * Inline text and empty payloads never touch wasm, but they still have to
   * pass the same integrity gate as the fountain path: the payload arrives
   * verbatim in the manifest, so anyone in earshot can rewrite both the text
   * and the checksum. Verifying here is the only thing that makes the UI's
   * "SHA-256 verified" badge true.
   */
  private completeNow(manifest: Manifest, data: Uint8Array): IngestEvent {
    if (data.length !== manifest.size || sha256Hex(data) !== manifest.sha256) {
      return { kind: "error", msgId: manifest.msgId, reason: "hash-mismatch" };
    }
    this.rememberCompleted(manifest.msgId, manifest);
    return { kind: "complete", message: { manifest, data } };
  }
}

/**
 * Header metadata shared by v1 and v2 packets, used only for progress/UI. It
 * never validates payload semantics.
 */
export function packetMeta(bytes: Uint8Array): {
  version: number;
  msgId: number;
  seq: number;
  total: number;
} | null {
  if (bytes.length < 20) return null;
  if (bytes[0] !== 0x53 || bytes[1] !== 0x44) return null;
  const version = bytes[2]!;
  if (version === FOUNTAIN_VERSION) {
    return { version, msgId: readU32(bytes, 4), seq: 0, total: 0 };
  }
  if (version === 1) {
    return { version, msgId: readU32(bytes, 4), seq: readU16(bytes, 8), total: readU16(bytes, 10) };
  }
  return null;
}
