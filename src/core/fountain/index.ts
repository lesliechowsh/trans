/**
 * RFC 6330 (RaptorQ) fountain link layer — parameterized per-transport MTU.
 *
 * The sender turns the whole message into source + repair symbols. The receiver
 * only needs any K distinct symbols to reconstruct the message, where
 * `K = ceil(transferLength / mtu)`.
 *
 * Standard v2 wire packet (20-byte header + payload, max 1337 bytes):
 *   0..2   "SD"
 *   2      version = 2
 *   3      type: 1 = manifest, 2 = fountain symbol
 *   4..8   msgId (u32 BE, non-zero)
 *   8..12  transferLength (u32 BE)
 *   12..14 mtu (u16 BE; 0 for manifest-only, else 8-byte aligned in [64, 1312])
 *   14..16 payloadLen (u16 BE)
 *   16..20 CRC32 over bytes [0,16) + payload
 *
 * Compact acoustic Tier-2 droplet (6-byte header + (mtu + 4)-byte symbol):
 *   0..2   msgId (u16 BE, non-zero)
 *   2..4   transferLength (u16 BE, 1..65535)
 *   4      version/flags = 0x10
 *   5      mtuDiv8 (u8, 8..164 -> mtu = mtuDiv8 * 8)
 *   6..    RaptorQ encoding symbol (mtu + 4 bytes; for mtu=64 -> 74 bytes total)
 */
import CRC32 from "crc-32";
import type { Decoder as RaptorQDecoder } from "raptorq";
import { sha256Hex, utf8DecodeStrict, utf8Encode } from "../protocol/codec";
import type { IngestEvent, Manifest, PayloadKind } from "../protocol/types";
import {
  assertRaptorQReady,
  Decoder,
  Encoder,
  ensureRaptorQ,
  isRaptorQReady,
} from "./raptorq";

export const FOUNTAIN_VERSION = 2;
export const FOUNTAIN_TYPE_MANIFEST = 1;
export const FOUNTAIN_TYPE_SYMBOL = 2;
export const FOUNTAIN_HEADER_SIZE = 20;
export const FOUNTAIN_MAX_PAYLOAD = 1317;
export const FOUNTAIN_MAX_PACKET_BYTES = FOUNTAIN_HEADER_SIZE + FOUNTAIN_MAX_PAYLOAD; // 1337
export const FOUNTAIN_MAX_MESSAGE_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * RaptorQ adds a 4-byte payload ID to every encoding packet, and rounds the
 * source-symbol size down to an 8-byte multiple. Declaring an 8-byte-aligned
 * MTU keeps `K = ceil(size / mtu)` equal to RaptorQ's exact requirement.
 */
export const FOUNTAIN_MTU = Math.floor((FOUNTAIN_MAX_PAYLOAD - 4) / 8) * 8; // 1312
/** RaptorQ panics (`unreachable`) for a packet size below its alignment. */
export const MIN_FOUNTAIN_MTU = 64;

/** Recommended 8-byte-aligned MTUs per transport profile. */
export const FOUNTAIN_MTU_PRESETS = {
  ultrasonic: 64,
  opticalRobust: 320,
  opticalBalanced: 640,
  opticalTurbo: 1096, // 1096 + 4 = 1100 B symbol payload
  default: FOUNTAIN_MTU,
} as const;

export const COMPACT_DROPLET_HEADER_BYTES = 6;
export const COMPACT_DROPLET_VERSION = 0x10;
export const MAX_ACTIVE_MESSAGES = 8;

const MAX_SYMBOLS = 0xffff;
const MAX_REPAIR = 512;
const INLINE_TEXT_LIMIT = 1000;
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

/**
 * Validate and align a requested RaptorQ MTU down to an 8-byte multiple in `[64, 1312]`.
 *
 * RaptorQ internally rounds `symbol_size` down to a multiple of 8 bytes and traps
 * below 64. Aligning up front (e.g., `1100 -> 1096`) keeps `payload.length === mtu + 4`
 * and `K = ceil(size / mtu)` exact across sender and receiver.
 */
export function alignFountainMtu(mtu: number): number {
  if (!Number.isInteger(mtu) || mtu > FOUNTAIN_MTU || mtu < MIN_FOUNTAIN_MTU) {
    throw new RangeError(
      `mtu must be an integer in [${MIN_FOUNTAIN_MTU}, ${FOUNTAIN_MTU}], got ${String(mtu)}`,
    );
  }
  return Math.floor(mtu / 8) * 8;
}

function resolveRepairCount(sourceSymbols: number, override?: number): number {
  if (override === undefined) {
    return Math.max(8, Math.min(MAX_REPAIR, sourceSymbols));
  }
  if (!Number.isInteger(override) || override < 0 || override > MAX_SYMBOLS) {
    throw new RangeError(`repairSymbols must be an integer in [0, ${MAX_SYMBOLS}]`);
  }
  return override;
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
  if (p.payload.length > FOUNTAIN_MAX_PAYLOAD) {
    throw new RangeError(`payload ${p.payload.length} > ${FOUNTAIN_MAX_PAYLOAD}`);
  }
  if (!isU32(p.msgId) || p.msgId === 0) throw new RangeError("msgId must be a non-zero u32");
  if (!isU32(p.transferLength)) throw new RangeError("transferLength must be a u32");
  if (!Number.isInteger(p.mtu) || p.mtu < 0 || p.mtu > 0xffff) {
    throw new RangeError("mtu must be a u16");
  }
  const out = new Uint8Array(FOUNTAIN_HEADER_SIZE + p.payload.length);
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
  out.set(p.payload, FOUNTAIN_HEADER_SIZE);
  return out;
}

/** Parse a v2 fountain packet. Accepts exact packets and zero-padded frames up to 1337 B. */
export function parseFountainPacket(bytes: Uint8Array): FountainPacket | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length < FOUNTAIN_HEADER_SIZE || bytes.length > FOUNTAIN_MAX_PACKET_BYTES) return null;
  if (bytes[0] !== 0x53 || bytes[1] !== 0x44) return null;
  if (bytes[2] !== FOUNTAIN_VERSION) return null;
  const typeByte = bytes[3]!;
  if (typeByte !== FOUNTAIN_TYPE_MANIFEST && typeByte !== FOUNTAIN_TYPE_SYMBOL) return null;
  const msgId = readU32(bytes, 4);
  if (msgId === 0) return null;
  const transferLength = readU32(bytes, 8);
  const mtu = readU16(bytes, 12);
  const payloadLen = readU16(bytes, 14);
  if (payloadLen > FOUNTAIN_MAX_PAYLOAD) return null;
  const end = FOUNTAIN_HEADER_SIZE + payloadLen;
  if (end > bytes.length) return null;
  for (let i = end; i < bytes.length; i++) if (bytes[i] !== 0) return null;
  const storedCrc = readU32(bytes, 16);
  const computedCrc =
    CRC32.buf(bytes.subarray(FOUNTAIN_HEADER_SIZE, end), CRC32.buf(bytes.subarray(0, 16))) >>> 0;
  if (storedCrc !== computedCrc) return null;
  return {
    msgId,
    type: typeByte === FOUNTAIN_TYPE_MANIFEST ? "manifest" : "symbol",
    transferLength,
    mtu,
    payload: bytes.slice(FOUNTAIN_HEADER_SIZE, end),
  };
}

function randomNonZeroU32(): number {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    for (let i = 0; i < 8; i++) {
      c.getRandomValues(buf);
      if (buf[0] !== 0) return buf[0]!;
    }
  }
  return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
}

function randomNonZeroU16(): number {
  return (randomNonZeroU32() & 0xffff) || 1;
}

function resolveMsgId(value: number | undefined): number {
  if (value === undefined) return randomNonZeroU32();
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
  if (bytes.length > FOUNTAIN_MAX_PAYLOAD) {
    throw new RangeError(`manifest payload ${bytes.length} > ${FOUNTAIN_MAX_PAYLOAD}`);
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
  /** Target RaptorQ MTU in `[64, 1312]` (aligned down to a multiple of 8). Default: `1312`. */
  mtu?: number;
  /** Optional repair symbols per source block override. */
  repairSymbols?: number;
  /** Allow short text (`<= 1000 B`) to travel inline in the manifest (default: `true`). */
  inline?: boolean;
}

export interface FountainBytesMeta {
  name: string;
  mime: string;
  msgId?: number;
  createdAt?: number;
  /** Target RaptorQ MTU in `[64, 1312]` (aligned down to a multiple of 8). Default: `1312`. */
  mtu?: number;
  /** Optional repair symbols per source block override. */
  repairSymbols?: number;
}

export interface FountainEnvelopeOptions {
  name?: string;
  kind?: PayloadKind;
  msgId?: number;
  createdAt?: number;
  /** Target RaptorQ MTU in `[64, 1312]` (aligned down to a multiple of 8). Default: `1312`. */
  mtu?: number;
  /** Optional repair symbols per source block override. */
  repairSymbols?: number;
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
 * Outgoing RFC 6330 message: manifest + encoded RaptorQ symbols with configurable
 * per-transport MTU (`64`, `320`, `640`, `1096`/`1100`, `1312`).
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

  /** Effective RaptorQ symbol MTU (0 for inline/empty messages). */
  get mtu(): number {
    return this.manifest.fountain?.mtu ?? 0;
  }

  static async fromText(text: string, opts: FountainTextOptions = {}): Promise<FountainMessage> {
    if (typeof text !== "string") throw new TypeError("text must be a string");
    const bytes = utf8Encode(text);
    if (bytes.length > FOUNTAIN_MAX_MESSAGE_BYTES) {
      throw new RangeError(`text is ${bytes.length} bytes; max ${FOUNTAIN_MAX_MESSAGE_BYTES}`);
    }
    const msgId = resolveMsgId(opts.msgId);
    const createdAt = resolveCreatedAt(opts.createdAt);
    const mtu = alignFountainMtu(opts.mtu ?? FOUNTAIN_MTU);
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

    if (opts.inline !== false && bytes.length <= INLINE_TEXT_LIMIT) {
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

    return FountainMessage.create(base, bytes, mtu, opts.repairSymbols);
  }

  static async fromBytes(
    kind: PayloadKind,
    data: Uint8Array,
    meta: FountainBytesMeta,
  ): Promise<FountainMessage> {
    if (!(data instanceof Uint8Array)) throw new TypeError("data must be a Uint8Array");
    if (data.length > FOUNTAIN_MAX_MESSAGE_BYTES) {
      throw new RangeError(`content ${data.length} bytes; max ${FOUNTAIN_MAX_MESSAGE_BYTES}`);
    }
    const mtu = alignFountainMtu(meta.mtu ?? FOUNTAIN_MTU);
    const base = {
      msgId: resolveMsgId(meta.msgId),
      kind,
      name: meta.name,
      mime: meta.mime,
      size: data.length,
      sha256: sha256Hex(data),
      createdAt: resolveCreatedAt(meta.createdAt),
    };
    return FountainMessage.create(base, data, mtu, meta.repairSymbols);
  }

  /**
   * Wrap a packed v3 binary envelope (`SD3...`) as a parameterized-MTU `FountainMessage`.
   */
  static async fromEnvelope(
    envelopeBytes: Uint8Array,
    opts: FountainEnvelopeOptions = {},
  ): Promise<FountainMessage> {
    return FountainMessage.fromBytes(opts.kind ?? "file", envelopeBytes, {
      name: opts.name ?? "payload.sd3",
      mime: "application/x-sonicdrop-v3",
      msgId: opts.msgId,
      createdAt: opts.createdAt,
      mtu: opts.mtu,
      repairSymbols: opts.repairSymbols,
    });
  }

  private static async create(
    base: Omit<Manifest, "v" | "chunks" | "fountain">,
    data: Uint8Array,
    mtu: number,
    repairOverride?: number,
  ): Promise<FountainMessage> {
    if (data.length === 0) {
      const empty = manifestFor(base, {
        transferLength: 0,
        mtu: 0,
        symbols: 0,
        sourceSymbols: 0,
      });
      return new FountainMessage(empty, manifestPacket(empty), []);
    }

    await ensureRaptorQ();
    const sourceSymbols = Math.ceil(data.length / mtu);
    const repair = resolveRepairCount(sourceSymbols, repairOverride);
    const encoder = Encoder.with_defaults(data, mtu);
    let encoded: Uint8Array[];
    try {
      encoded = encoder.encode(repair);
    } finally {
      encoder.free();
    }

    if (encoded.length === 0 || encoded.length > MAX_SYMBOLS) {
      throw new RangeError(`RaptorQ produced ${encoded.length} symbols`);
    }
    const symbols = encoded.map((packet) => {
      if (packet.length > FOUNTAIN_MAX_PAYLOAD) {
        throw new RangeError(`RaptorQ symbol ${packet.length} > ${FOUNTAIN_MAX_PAYLOAD}`);
      }
      return buildFountainPacket({
        msgId: base.msgId,
        type: "symbol",
        transferLength: data.length,
        mtu,
        payload: packet,
      });
    });
    const manifest = manifestFor(base, {
      transferLength: data.length,
      mtu,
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
  received: Set<number>;
  data?: Uint8Array;
}

function isPayloadKind(value: unknown): value is PayloadKind {
  return value === "text" || value === "file" || value === "image" || value === "bundle";
}

function validateFountainManifest(
  payload: Uint8Array,
  headerMsgId: number,
  maxMessageBytes: number,
  maxMtu: number,
): Manifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8DecodeStrict(payload));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (o["v"] !== 2 || o["msgId"] !== headerMsgId) return null;
  if (!isPayloadKind(o["kind"])) return null;
  if (typeof o["name"] !== "string" || typeof o["mime"] !== "string") return null;
  const size = o["size"];
  if (!isNonNegativeSafeInteger(size) || size > maxMessageBytes) return null;
  if (!isNonNegativeSafeInteger(o["createdAt"])) return null;
  if (typeof o["sha256"] !== "string" || !/^[0-9a-f]{64}$/.test(o["sha256"])) return null;
  const f = o["fountain"] as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object") return null;
  const transferLength = f["transferLength"];
  const mtu = f["mtu"];
  const symbols = f["symbols"];
  const sourceSymbols = f["sourceSymbols"];
  if (!isNonNegativeSafeInteger(transferLength) || transferLength > maxMessageBytes) {
    return null;
  }
  if (!Number.isInteger(mtu) || (mtu as number) < 0 || (mtu as number) > maxMtu) return null;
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
      (mtu as number) % 8 !== 0 ||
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

export interface FountainAssemblerOptions {
  /** Optional upper bound on accepted symbol MTU (defaults to `FOUNTAIN_MTU = 1312`). */
  maxMtu?: number;
  /** Optional exact transport MTU filter (aligned down to a multiple of 8). */
  expectedMtu?: number;
  /** Optional upper bound on accepted message bytes (defaults to `FOUNTAIN_MAX_MESSAGE_BYTES`). */
  maxMessageBytes?: number;
}

/**
 * Reassembles v2 fountain messages with any valid 8-byte-aligned MTU in `[64, 1312]`.
 *
 * Synchronous hot path: call `await ensureRaptorQ()` once before ingesting symbols.
 */
export class FountainAssembler {
  private readonly states = new Map<number, State>();
  private readonly completed = new Map<number, Manifest>();
  private readonly maxMtu: number;
  private readonly expectedMtu: number | null;
  private readonly maxMessageBytes: number;

  constructor(opts: FountainAssemblerOptions = {}) {
    this.maxMtu = opts.maxMtu !== undefined ? alignFountainMtu(opts.maxMtu) : FOUNTAIN_MTU;
    this.expectedMtu = opts.expectedMtu !== undefined ? alignFountainMtu(opts.expectedMtu) : null;
    if (this.expectedMtu !== null && this.expectedMtu > this.maxMtu) {
      throw new RangeError(`expectedMtu (${this.expectedMtu}) exceeds maxMtu (${this.maxMtu})`);
    }
    const maxBytes = opts.maxMessageBytes ?? FOUNTAIN_MAX_MESSAGE_BYTES;
    if (!isNonNegativeSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > FOUNTAIN_MAX_MESSAGE_BYTES) {
      throw new RangeError(`maxMessageBytes must be in [1, ${FOUNTAIN_MAX_MESSAGE_BYTES}]`);
    }
    this.maxMessageBytes = maxBytes;
  }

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
    if (transferLength <= 0 || transferLength > this.maxMessageBytes) return null;
    // Below MIN_FOUNTAIN_MTU raptorq panics inside wasm; above FOUNTAIN_MTU it would
    // silently truncate; non-8-byte-aligned MTUs disagree with symbol_size.
    if (
      !Number.isInteger(mtu) ||
      mtu < MIN_FOUNTAIN_MTU || mtu > FOUNTAIN_MTU ||
      mtu > this.maxMtu ||
      mtu % 8 !== 0
    ) {
      return null;
    }
    if (this.expectedMtu !== null && mtu !== this.expectedMtu) {
      return null;
    }
    const existing = this.states.get(msgId);
    if (existing) {
      // Contract: a header that disagrees with the one already held for this
      // msgId is rejected, not silently re-interpreted.
      if (existing.transferLength !== transferLength || existing.mtu !== mtu) return null;
      return existing;
    }
    const state: State = { transferLength, mtu, received: new Set() };
    this.states.set(msgId, state);
    this.evictOverflow();
    return this.states.get(msgId) ?? null;
  }

  /** Bounded FIFO eviction: oldest live message is dropped first. */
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
      assertRaptorQReady();
      try {
        state.decoder = Decoder.with_defaults(BigInt(state.transferLength), state.mtu);
      } catch {
        /* istanbul ignore next -- defensive guard: raptorq rejects invalid geometries */
        state.decoder = undefined;
        /* istanbul ignore next */
        return { kind: "error", msgId: packet.msgId, reason: "bad-packet" };
      }
    }
    const payloadId = readU32(packet.payload, 0);
    state.received.add(payloadId);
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
      total: state.manifest?.fountain?.sourceSymbols ?? Math.ceil(state.transferLength / state.mtu),
    };
  }

  private ingestManifest(packet: FountainPacket): IngestEvent | null {
    const manifest = validateFountainManifest(
      packet.payload,
      packet.msgId,
      this.maxMessageBytes,
      this.maxMtu,
    );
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
   * Inline text and empty payloads never touch wasm, but they still pass the
   * same SHA-256 integrity gate as the fountain path.
   */
  private completeNow(manifest: Manifest, data: Uint8Array): IngestEvent {
    if (data.length !== manifest.size || sha256Hex(data) !== manifest.sha256) {
      return { kind: "error", msgId: manifest.msgId, reason: "hash-mismatch" };
    }
    this.rememberCompleted(manifest.msgId, manifest);
    return { kind: "complete", message: { manifest, data } };
  }
}

/* ------------------------------------------------------------------ *
 * Compact Tier-2 Fountain Droplets (6-byte header, exact 74 B @ mtu=64)
 * Designed for low-bandwidth ultrasonic frames that carry self-verifying
 * v3 SD3 envelopes (which include their own metadata & trailing SHA-256).
 * ------------------------------------------------------------------ */

export interface CompactDroplet {
  msgId: number;
  transferLength: number;
  mtu: number;
  symbol: Uint8Array;
}

export interface CompactDropletBatch {
  msgId: number;
  transferLength: number;
  mtu: number;
  sourceSymbols: number;
  droplets: Uint8Array[];
}

export interface CompactDropletOptions {
  /** Target RaptorQ MTU in `[64, 1312]` (default: `64` for ultrasonic Tier-2). */
  mtu?: number;
  /** Optional non-zero u16 message identifier. */
  msgId?: number;
  /** Optional repair symbol count override. */
  repairSymbols?: number;
}

export type CompactIngestEvent =
  | { kind: "progress"; msgId: number; received: number; required: number; transferLength: number }
  | { kind: "complete"; msgId: number; data: Uint8Array }
  | { kind: "duplicate"; msgId: number }
  | { kind: "error"; msgId: number | null; reason: "bad-packet" };

/**
 * Encode a self-verifying payload (such as a v3 `SD3` envelope, `1..65535 B`) into
 * compact headerless-manifest RaptorQ droplets. At `mtu = 64`, each droplet is
 * exactly `6 + 68 = 74 bytes`, fitting inside an 80-byte ultrasonic `0x52` frame.
 */
export async function createCompactDroplets(
  data: Uint8Array,
  opts: CompactDropletOptions = {},
): Promise<CompactDropletBatch> {
  if (!(data instanceof Uint8Array)) throw new TypeError("data must be a Uint8Array");
  if (data.length < 1 || data.length > 0xffff) {
    throw new RangeError(`compact droplet payload must be 1..65535 bytes, got ${data.length}`);
  }
  const mtu = alignFountainMtu(opts.mtu ?? FOUNTAIN_MTU_PRESETS.ultrasonic);
  const msgId = opts.msgId ?? randomNonZeroU16();
  if (!Number.isInteger(msgId) || msgId < 1 || msgId > 0xffff) {
    throw new RangeError("compact droplet msgId must be an integer in [1, 65535]");
  }

  await ensureRaptorQ();
  const sourceSymbols = Math.ceil(data.length / mtu);
  const repair = resolveRepairCount(sourceSymbols, opts.repairSymbols);
  const encoder = Encoder.with_defaults(data, mtu);
  let encoded: Uint8Array[];
  try {
    encoded = encoder.encode(repair);
  } finally {
    encoder.free();
  }

  const mtuDiv8 = mtu / 8;
  const droplets = encoded.map((symbol) => {
    const out = new Uint8Array(COMPACT_DROPLET_HEADER_BYTES + symbol.length);
    writeU16(out, 0, msgId);
    writeU16(out, 2, data.length);
    out[4] = COMPACT_DROPLET_VERSION;
    out[5] = mtuDiv8;
    out.set(symbol, COMPACT_DROPLET_HEADER_BYTES);
    return out;
  });

  return {
    msgId,
    transferLength: data.length,
    mtu,
    sourceSymbols,
    droplets,
  };
}

/** Parse and validate a compact Tier-2 fountain droplet. */
export function parseCompactDroplet(bytes: Uint8Array): CompactDroplet | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length < COMPACT_DROPLET_HEADER_BYTES + MIN_FOUNTAIN_MTU + 4) return null;
  const msgId = readU16(bytes, 0);
  if (msgId === 0) return null;
  const transferLength = readU16(bytes, 2);
  if (transferLength === 0) return null;
  if (bytes[4] !== COMPACT_DROPLET_VERSION) return null;
  const mtuDiv8 = bytes[5]!;
  if (mtuDiv8 < MIN_FOUNTAIN_MTU / 8 || mtuDiv8 > FOUNTAIN_MTU / 8) return null;
  const mtu = mtuDiv8 * 8;
  const symbolLen = bytes.length - COMPACT_DROPLET_HEADER_BYTES;
  if (symbolLen !== mtu + 4) return null;
  return {
    msgId,
    transferLength,
    mtu,
    symbol: bytes.slice(COMPACT_DROPLET_HEADER_BYTES),
  };
}

interface CompactState {
  decoder: RaptorQDecoder;
  transferLength: number;
  mtu: number;
  required: number;
  received: Set<number>;
}

/**
 * Reassembles compact Tier-2 droplets (typically carrying a self-verifying v3 `SD3`
 * envelope over silent ultrasound). Caller should verify the completed bytes via `unpackPayload`.
 */
export class CompactFountainAssembler {
  private readonly states = new Map<number, CompactState>();
  private readonly completed = new Set<number>();

  get active(): number {
    return this.states.size;
  }

  reset(): void {
    for (const state of this.states.values()) state.decoder.free();
    this.states.clear();
    this.completed.clear();
  }

  ingest(dropletBytes: Uint8Array): CompactIngestEvent {
    const droplet = parseCompactDroplet(dropletBytes);
    if (!droplet) return { kind: "error", msgId: null, reason: "bad-packet" };
    if (this.completed.has(droplet.msgId)) {
      return { kind: "duplicate", msgId: droplet.msgId };
    }

    let state = this.states.get(droplet.msgId);
    if (state) {
      if (state.transferLength !== droplet.transferLength || state.mtu !== droplet.mtu) {
        return { kind: "error", msgId: droplet.msgId, reason: "bad-packet" };
      }
    } else {
      assertRaptorQReady();
      const decoder = Decoder.with_defaults(BigInt(droplet.transferLength), droplet.mtu);
      state = {
        decoder,
        transferLength: droplet.transferLength,
        mtu: droplet.mtu,
        required: Math.ceil(droplet.transferLength / droplet.mtu),
        received: new Set(),
      };
      this.states.set(droplet.msgId, state);
      if (this.states.size > MAX_ACTIVE_MESSAGES) {
        const oldest = this.states.keys().next().value;
        if (oldest !== undefined) {
          this.states.get(oldest)?.decoder.free();
          this.states.delete(oldest);
        }
      }
    }

    state.received.add(readU32(droplet.symbol, 0));
    let decoded: Uint8Array | undefined;
    try {
      decoded = state.decoder.decode(droplet.symbol);
    } catch {
      return { kind: "error", msgId: droplet.msgId, reason: "bad-packet" };
    }

    if (decoded) {
      state.decoder.free();
      this.states.delete(droplet.msgId);
      this.completed.add(droplet.msgId);
      while (this.completed.size > COMPLETED_CACHE_LIMIT) {
        const oldest = this.completed.values().next().value;
        if (oldest === undefined) break;
        this.completed.delete(oldest);
      }
      return { kind: "complete", msgId: droplet.msgId, data: decoded };
    }

    return {
      kind: "progress",
      msgId: droplet.msgId,
      received: state.received.size,
      required: state.required,
      transferLength: state.transferLength,
    };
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
  if (bytes.length < FOUNTAIN_HEADER_SIZE) return null;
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

export { assertRaptorQReady, ensureRaptorQ, isRaptorQReady };
