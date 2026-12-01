import CRC32 from "crc-32";

/** Fixed 4-byte silent ultrasonic acknowledgment frame size (`1.024 s` on MT_FASTEST). */
export const ACK_FRAME_BYTES = 4;
/** Fixed short ultrasonic burst size in bytes (fast path for OTPs/URLs/short text). */
export const SHORT_FRAME_BYTES = 32;
/**
 * Fixed standard ultrasonic wire frame size in bytes.
 * Empirically verified hard cap of `@vpalmisano/ggwave@0.4.3-2` fixed-length mode
 * (`<= 64 B` decodes 100% across MT_FASTEST/DT_FASTEST/MT_FAST; `> 64 B` fails inside WASM).
 * Larger single/fountain payloads (`58..110 B`, including 74 B compact and 88 B v2 RaptorQ
 * droplets) are transparently fragmented across 2×64 B wire frames and reassembled on RX.
 */
export const STD_FRAME_BYTES = 64;

/** Non-zero magic byte for 4-byte silent half-duplex ACK frames. */
export const ACK_FRAME_MAGIC = 0x41; // 'A'
/** Non-zero magic byte for 32-byte single-frame bursts. */
export const SHORT_SINGLE_MAGIC = 0x53; // 'S'
/** Non-zero magic byte for 64-byte single-frame bursts. */
export const STD_SINGLE_MAGIC = 0x54; // 'T'
/** Non-zero magic byte for 64-byte single-part RaptorQ fountain droplets. */
export const STD_FOUNTAIN_MAGIC = 0x52; // 'R'
/** Non-zero magic byte for 64-byte multi-part ultrasonic fragment frames. */
export const PART_FRAME_MAGIC = 0x50; // 'P'
/** Non-zero magic byte for 32-byte ultra-compact single-frame text fast-path. */
export const SHORT_TEXT_MAGIC = 0x55; // 'U'
/** Non-zero magic byte for 64-byte ultra-compact single-frame text fast-path. */
export const STD_TEXT_MAGIC = 0x56; // 'V'
/** Non-zero magic byte for self-contained 64-byte multi-chunk data frames. */
export const CHUNK_FRAME_MAGIC = 0x43; // 'C'
/** Non-zero magic byte for self-contained 64-byte XOR parity frames. */
export const PARITY_FRAME_MAGIC = 0x58; // 'X'

/** Maximum number of 64-byte wire fragments per logical acoustic frame. */
export const MAX_FRAME_PARTS = 2;
/** Header bytes in a 64-byte fragment frame (`magic + meta + groupId + flags + chunkLen`). */
const PART_HEADER_BYTES = 5;
/** Maximum payload chunk bytes carried in a single 64-byte fragment frame (`64 - 5 - 4`). */
export const PART_MAX_CHUNK = STD_FRAME_BYTES - PART_HEADER_BYTES - 4; // 55

/** Maximum payload bytes carried in a 32-byte single-frame burst (`32 - 3 - 4`). */
export const SHORT_MAX_PAYLOAD = SHORT_FRAME_BYTES - 7; // 25
/** Maximum payload bytes carried in a direct 64-byte single-frame burst (`64 - 3 - 4`). */
export const STD_SINGLE_DIRECT_MAX = STD_FRAME_BYTES - 7; // 57
/** Maximum payload bytes carried in a direct 64-byte fountain frame (`64 - 2 - 4`). */
export const STD_FOUNTAIN_DIRECT_MAX = STD_FRAME_BYTES - 6; // 58
/** Maximum payload bytes carried in a single logical frame (up to 2×64 B parts = 110 B). */
export const STD_SINGLE_MAX_PAYLOAD = PART_MAX_CHUNK * MAX_FRAME_PARTS; // 110
/** Maximum binary fountain packet bytes carried per logical droplet (up to 2×64 B parts = 110 B). */
export const STD_FOUNTAIN_MAX_PAYLOAD = PART_MAX_CHUNK * MAX_FRAME_PARTS; // 110

/** Maximum bytes carried in a 32-byte compact text fast-path burst. */
export const COMPACT_TEXT_SHORT_MAX = SHORT_FRAME_BYTES - 7; // 25
/** Maximum bytes carried in a 64-byte compact text fast-path burst (zero fragmentation). */
export const COMPACT_TEXT_MAX_BYTES = STD_FRAME_BYTES - 7; // 57

/** Header bytes in a 64-byte self-contained chunk or XOR parity frame. */
const CHUNK_HEADER_BYTES = 8;
/** Data bytes carried in each 64-byte self-contained chunk frame (`64 - 8 - 4`). */
export const CHUNK_DATA_BYTES = STD_FRAME_BYTES - CHUNK_HEADER_BYTES - 4; // 52
/** Maximum number of data chunks per acoustic chunked message (fits in 16-bit XOR mask). */
export const MAX_ACOUSTIC_CHUNKS = 16;
/** Maximum payload bytes carried by `encodeAcousticChunks` (`16 * 52 = 832 B`). */
export const MAX_CHUNK_PAYLOAD_BYTES = CHUNK_DATA_BYTES * MAX_ACOUSTIC_CHUNKS;

export type AcousticFrameInput =
  | { readonly kind: "single"; readonly payload: Uint8Array; readonly flags?: number }
  | { readonly kind: "fountain"; readonly payload: Uint8Array }
  | { readonly kind: "compact-text"; readonly payload: Uint8Array; readonly compressed: boolean }
  | { readonly kind: "chunk"; readonly payload: Uint8Array }
  | { readonly kind: "ack"; readonly ackTag: number };

export type DecodedAcousticFrame =
  | {
      readonly kind: "single";
      readonly frameBytes: typeof SHORT_FRAME_BYTES | typeof STD_FRAME_BYTES;
      readonly flags: number;
      readonly payload: Uint8Array;
    }
  | {
      readonly kind: "fountain";
      readonly frameBytes: typeof STD_FRAME_BYTES;
      readonly payload: Uint8Array;
    }
  | {
      readonly kind: "compact-text";
      readonly frameBytes: typeof SHORT_FRAME_BYTES | typeof STD_FRAME_BYTES;
      readonly compressed: boolean;
      readonly payload: Uint8Array;
    }
  | {
      readonly kind: "chunk";
      readonly frameBytes: typeof STD_FRAME_BYTES;
      readonly payload: Uint8Array;
    }
  | {
      readonly kind: "ack";
      readonly frameBytes: typeof ACK_FRAME_BYTES;
      readonly ackTag: number;
    };

export interface DecodedAcousticPart {
  readonly kind: "single" | "fountain";
  readonly groupId: number;
  readonly flags: number;
  readonly partIndex: number;
  readonly partCount: number;
  readonly chunk: Uint8Array;
}

export type AcousticChunkEvent =
  | {
      readonly kind: "progress";
      readonly msgId: number;
      readonly received: number;
      readonly total: number;
    }
  | {
      readonly kind: "complete";
      readonly msgId: number;
      readonly data: Uint8Array;
    };

function writeU16BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 8) & 0xff;
  buf[offset + 1] = value & 0xff;
}

function readU16BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset]! << 8) | buf[offset + 1]!) >>> 0;
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) |
      (buf[offset + 1]! << 16) |
      (buf[offset + 2]! << 8) |
      buf[offset + 3]!) >>>
    0
  );
}

function computeCrc32(data: Uint8Array): number {
  return CRC32.buf(data) >>> 0;
}

function verifyWireCrc(raw: Uint8Array): boolean {
  const expectedCrc = readU32BE(raw, raw.length - 4);
  const actualCrc = computeCrc32(raw.subarray(0, raw.length - 4));
  if (expectedCrc !== actualCrc) {
    return false;
  }
  return true;
}

function popcount16(mask: number): number {
  let x = mask & 0xffff;
  let count = 0;
  while (x !== 0) {
    x &= x - 1;
    count += 1;
  }
  return count;
}

function derivePartGroupId(
  kind: "single" | "fountain",
  flags: number,
  payload: Uint8Array,
): number {
  const seed = new Uint8Array(payload.length + 2);
  seed[0] = kind === "fountain" ? 1 : 0;
  seed[1] = flags;
  seed.set(payload, 2);
  return computeCrc32(seed) & 0xff;
}

function encodePartFrames(
  kind: "single" | "fountain",
  payload: Uint8Array,
  flags: number,
): Uint8Array {
  const partCount = Math.ceil(payload.length / PART_MAX_CHUNK);
  const groupId = derivePartGroupId(kind, flags, payload);
  const combined = new Uint8Array(STD_FRAME_BYTES * partCount);

  for (let i = 0; i < partCount; i++) {
    const start = i * PART_MAX_CHUNK;
    const chunk = payload.subarray(start, Math.min(payload.length, start + PART_MAX_CHUNK));
    const frame = combined.subarray(i * STD_FRAME_BYTES, (i + 1) * STD_FRAME_BYTES);
    frame[0] = PART_FRAME_MAGIC;
    frame[1] = (kind === "fountain" ? 0x80 : 0) | ((i & 0x07) << 4) | (partCount & 0x0f);
    frame[2] = groupId;
    frame[3] = flags;
    frame[4] = chunk.length;
    frame.set(chunk, PART_HEADER_BYTES);
    writeU32BE(frame, STD_FRAME_BYTES - 4, computeCrc32(frame.subarray(0, STD_FRAME_BYTES - 4)));
  }

  return combined;
}

function buildChunkDataFrame(
  msgId: number,
  idx: number,
  total: number,
  dataLen: number,
  totalLen: number,
  block: Uint8Array,
): Uint8Array {
  const frame = new Uint8Array(STD_FRAME_BYTES);
  frame[0] = CHUNK_FRAME_MAGIC;
  writeU16BE(frame, 1, msgId);
  frame[3] = idx;
  frame[4] = total;
  frame[5] = dataLen;
  writeU16BE(frame, 6, totalLen);
  frame.set(block, CHUNK_HEADER_BYTES);
  writeU32BE(frame, STD_FRAME_BYTES - 4, computeCrc32(frame.subarray(0, STD_FRAME_BYTES - 4)));
  return frame;
}

function buildChunkParityFrame(
  msgId: number,
  total: number,
  totalLen: number,
  mask: number,
  blocks: readonly Uint8Array[],
): Uint8Array {
  const frame = new Uint8Array(STD_FRAME_BYTES);
  frame[0] = PARITY_FRAME_MAGIC;
  writeU16BE(frame, 1, msgId);
  frame[3] = mask & 0xff;
  frame[4] = total;
  frame[5] = (mask >>> 8) & 0xff;
  writeU16BE(frame, 6, totalLen);

  for (let bit = 0; bit < total; bit++) {
    if ((mask & (1 << bit)) === 0) continue;
    const src = blocks[bit]!;
    for (let b = 0; b < CHUNK_DATA_BYTES; b++) {
      frame[CHUNK_HEADER_BYTES + b] = frame[CHUNK_HEADER_BYTES + b]! ^ src[b]!;
    }
  }

  writeU32BE(frame, STD_FRAME_BYTES - 4, computeCrc32(frame.subarray(0, STD_FRAME_BYTES - 4)));
  return frame;
}

type ParsedChunkWire =
  | {
      readonly type: "data";
      readonly msgId: number;
      readonly idx: number;
      readonly total: number;
      readonly totalLen: number;
      readonly block: Uint8Array;
    }
  | {
      readonly type: "parity";
      readonly msgId: number;
      readonly mask: number;
      readonly total: number;
      readonly totalLen: number;
      readonly xorBlock: Uint8Array;
    };

function parseChunkWireHeader(raw: Uint8Array): ParsedChunkWire | null {
  if (raw.length !== STD_FRAME_BYTES) return null;
  const magic = raw[0]!;
  if (magic !== CHUNK_FRAME_MAGIC && magic !== PARITY_FRAME_MAGIC) return null;

  const msgId = readU16BE(raw, 1);
  const total = raw[4]!;
  const totalLen = readU16BE(raw, 6);

  if (total < 1 || total > MAX_ACOUSTIC_CHUNKS) return null;
  const minTotalLen = (total - 1) * CHUNK_DATA_BYTES + 1;
  const maxTotalLen = total * CHUNK_DATA_BYTES;
  if (totalLen < minTotalLen || totalLen > maxTotalLen) return null;

  if (magic === CHUNK_FRAME_MAGIC) {
    const idx = raw[3]!;
    const dataLen = raw[5]!;
    if (idx >= total) return null;
    const expectedLen =
      idx < total - 1 ? CHUNK_DATA_BYTES : totalLen - (total - 1) * CHUNK_DATA_BYTES;
    if (dataLen !== expectedLen) return null;
    return {
      type: "data",
      msgId,
      idx,
      total,
      totalLen,
      block: raw.slice(CHUNK_HEADER_BYTES, CHUNK_HEADER_BYTES + CHUNK_DATA_BYTES),
    };
  }

  if (total < 2) return null;
  const mask = raw[3]! | (raw[5]! << 8);
  const validBits = (1 << total) - 1;
  if ((mask & ~validBits) !== 0 || popcount16(mask) < 2) return null;

  return {
    type: "parity",
    msgId,
    mask,
    total,
    totalLen,
    xorBlock: raw.slice(CHUNK_HEADER_BYTES, CHUNK_HEADER_BYTES + CHUNK_DATA_BYTES),
  };
}

/**
 * Compute a deterministic 16-bit silent ACK tag from the payload's CRC32
 * (`((crc >>> 16) ^ (crc & 0xffff)) & 0xffff`), requiring zero extra header bytes
 * on existing data frames.
 */
export function computeAcousticAckTag(payload: Uint8Array): number {
  const crc = computeCrc32(payload);
  return ((crc >>> 16) ^ (crc & 0xffff)) & 0xffff;
}

/**
 * Encode a 4-byte silent half-duplex ACK frame:
 * `[0x41 ('A'), tagHi, tagLo, crc8]` where `crc8 = CRC32(bytes[0..3]) & 0xff`.
 */
export function encodeAcousticAckFrame(ackTag: number): Uint8Array {
  if (!Number.isInteger(ackTag) || ackTag < 0 || ackTag > 0xffff) {
    throw new RangeError(`Acoustic ACK tag must be an integer in [0, 65535], got ${ackTag}`);
  }
  const frame = new Uint8Array(ACK_FRAME_BYTES);
  frame[0] = ACK_FRAME_MAGIC;
  writeU16BE(frame, 1, ackTag);
  frame[3] = computeCrc32(frame.subarray(0, 3)) & 0xff;
  return frame;
}

/**
 * Strictly validate and decode a 4-byte silent half-duplex ACK frame.
 * Returns `null` on wrong length, wrong magic, or CRC8 mismatch.
 */
export function decodeAcousticAckFrame(raw: Uint8Array): {
  readonly kind: "ack";
  readonly frameBytes: typeof ACK_FRAME_BYTES;
  readonly ackTag: number;
} | null {
  if (raw.length !== ACK_FRAME_BYTES || raw[0] !== ACK_FRAME_MAGIC) {
    return null;
  }
  const expectedCrc8 = computeCrc32(raw.subarray(0, 3)) & 0xff;
  if (raw[3] !== expectedCrc8) {
    return null;
  }
  return {
    kind: "ack",
    frameBytes: ACK_FRAME_BYTES,
    ackTag: readU16BE(raw, 1),
  };
}

/**
 * Encode an ultra-compact single-frame text burst (`1..25 B` → 32 B frame,
 * `26..57 B` → 64 B frame) with zero fragmentation and trailing CRC32.
 */
export function encodeCompactTextFrame(payload: Uint8Array, compressed: boolean): Uint8Array {
  if (payload.length === 0 || payload.length > COMPACT_TEXT_MAX_BYTES) {
    throw new RangeError(
      `Compact ultrasonic text length ${payload.length} out of range [1, ${COMPACT_TEXT_MAX_BYTES}]`,
    );
  }

  const isShort = payload.length <= COMPACT_TEXT_SHORT_MAX;
  const frameBytes = isShort ? SHORT_FRAME_BYTES : STD_FRAME_BYTES;
  const frame = new Uint8Array(frameBytes);
  frame[0] = isShort ? SHORT_TEXT_MAGIC : STD_TEXT_MAGIC;
  frame[1] = compressed ? 0x01 : 0x00;
  frame[2] = payload.length;
  frame.set(payload, 3);
  writeU32BE(frame, frameBytes - 4, computeCrc32(frame.subarray(0, frameBytes - 4)));
  return frame;
}

/**
 * Encode an arbitrary payload (`1..832 B`) into self-contained 64-byte data chunks
 * interleaved with pairwise XOR parity frames plus a full-block XOR parity frame.
 * Every emitted frame is an exact 64-byte wire frame (zero 2-part fragmentation).
 */
export function encodeAcousticChunks(payload: Uint8Array, msgId?: number): Uint8Array[] {
  if (payload.length === 0 || payload.length > MAX_CHUNK_PAYLOAD_BYTES) {
    throw new RangeError(
      `Acoustic chunk payload length ${payload.length} out of range [1, ${MAX_CHUNK_PAYLOAD_BYTES}]`,
    );
  }

  const resolvedMsgId =
    msgId !== undefined ? msgId & 0xffff : computeCrc32(payload) & 0xffff;
  const total = Math.ceil(payload.length / CHUNK_DATA_BYTES);
  const blocks: Uint8Array[] = [];
  const dataFrames: Uint8Array[] = [];

  for (let i = 0; i < total; i++) {
    const start = i * CHUNK_DATA_BYTES;
    const slice = payload.subarray(start, Math.min(payload.length, start + CHUNK_DATA_BYTES));
    const padded = new Uint8Array(CHUNK_DATA_BYTES);
    padded.set(slice, 0);
    blocks.push(padded);
    dataFrames.push(
      buildChunkDataFrame(resolvedMsgId, i, total, slice.length, payload.length, padded),
    );
  }

  if (total === 1) {
    return dataFrames;
  }

  const schedule: Uint8Array[] = [];
  for (let i = 0; i < total; i += 2) {
    schedule.push(dataFrames[i]!);
    if (i + 1 < total) {
      schedule.push(dataFrames[i + 1]!);
      schedule.push(
        buildChunkParityFrame(
          resolvedMsgId,
          total,
          payload.length,
          (1 << i) | (1 << (i + 1)),
          blocks,
        ),
      );
    }
  }

  // For total === 2, the single pairwise parity (mask 0b11) IS already the full-block parity.
  if (total > 2) {
    schedule.push(
      buildChunkParityFrame(resolvedMsgId, total, payload.length, (1 << total) - 1, blocks),
    );
  }

  return schedule;
}

/**
 * Encode a single-frame ultrasonic burst (`1..25 B` → 32 B frame,
 * `26..57 B` → 64 B frame, `58..110 B` → 2×64 B concatenated part frames)
 * with non-zero magic byte(s) and per-wire-frame CRC32.
 */
export function encodeSingleAcousticFrame(payload: Uint8Array, flags = 0): Uint8Array {
  if (payload.length === 0 || payload.length > STD_SINGLE_MAX_PAYLOAD) {
    throw new RangeError(
      `Single ultrasonic payload length ${payload.length} out of range [1, ${STD_SINGLE_MAX_PAYLOAD}]`,
    );
  }
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) {
    throw new RangeError(`Acoustic frame flags must be an integer in [0, 255], got ${flags}`);
  }

  if (payload.length > STD_SINGLE_DIRECT_MAX) {
    return encodePartFrames("single", payload, flags);
  }

  const isShort = payload.length <= SHORT_MAX_PAYLOAD;
  const frameBytes = isShort ? SHORT_FRAME_BYTES : STD_FRAME_BYTES;
  const frame = new Uint8Array(frameBytes);
  frame[0] = isShort ? SHORT_SINGLE_MAGIC : STD_SINGLE_MAGIC;
  frame[1] = flags;
  frame[2] = payload.length;
  frame.set(payload, 3);
  writeU32BE(frame, frameBytes - 4, computeCrc32(frame.subarray(0, frameBytes - 4)));
  return frame;
}

/**
 * Wrap an arbitrary binary fountain packet (`1..58 B` → 64 B frame,
 * `59..110 B` → 2×64 B concatenated part frames, e.g. 74 B compact or 88 B v2 droplets)
 * with per-wire-frame CRC32.
 */
export function encodeFountainAcousticFrame(packet: Uint8Array): Uint8Array {
  if (packet.length === 0 || packet.length > STD_FOUNTAIN_MAX_PAYLOAD) {
    throw new RangeError(
      `Fountain ultrasonic packet length ${packet.length} out of range [1, ${STD_FOUNTAIN_MAX_PAYLOAD}]`,
    );
  }

  if (packet.length > STD_FOUNTAIN_DIRECT_MAX) {
    return encodePartFrames("fountain", packet, 0);
  }

  const frame = new Uint8Array(STD_FRAME_BYTES);
  frame[0] = STD_FOUNTAIN_MAGIC;
  frame[1] = packet.length;
  frame.set(packet, 2);
  writeU32BE(frame, STD_FRAME_BYTES - 4, computeCrc32(frame.subarray(0, STD_FRAME_BYTES - 4)));
  return frame;
}

/** Unified frame encoder for single bursts, compact text, chunks, fountain droplets, and ACKs. */
export function encodeAcousticFrame(input: AcousticFrameInput): Uint8Array {
  switch (input.kind) {
    case "single":
      return encodeSingleAcousticFrame(input.payload, input.flags ?? 0);
    case "fountain":
      return encodeFountainAcousticFrame(input.payload);
    case "compact-text":
      return encodeCompactTextFrame(input.payload, input.compressed);
    case "chunk": {
      if (!verifyWireCrc(input.payload) || !parseChunkWireHeader(input.payload)) {
        throw new RangeError("Invalid pre-framed 64-byte acoustic chunk or XOR parity frame");
      }
      return input.payload.slice();
    }
    case "ack":
      return encodeAcousticAckFrame(input.ackTag);
  }
}

/** Split an encoded acoustic frame buffer into its individual `<= 64 B` wire frames. */
export function splitAcousticWireFrames(encoded: Uint8Array): Uint8Array[] {
  if (
    encoded.length === ACK_FRAME_BYTES ||
    encoded.length === SHORT_FRAME_BYTES ||
    encoded.length === STD_FRAME_BYTES
  ) {
    return [encoded];
  }
  if (
    encoded.length > STD_FRAME_BYTES &&
    encoded.length % STD_FRAME_BYTES === 0 &&
    encoded.length <= STD_FRAME_BYTES * MAX_FRAME_PARTS
  ) {
    const parts: Uint8Array[] = [];
    for (let off = 0; off < encoded.length; off += STD_FRAME_BYTES) {
      parts.push(encoded.subarray(off, off + STD_FRAME_BYTES));
    }
    return parts;
  }
  throw new RangeError(`Invalid encoded acoustic frame length: ${encoded.length}`);
}

/** Decode a single 64-byte multi-part fragment frame (`PART_FRAME_MAGIC`). */
export function decodeAcousticPartFrame(raw: Uint8Array): DecodedAcousticPart | null {
  if (raw.length !== STD_FRAME_BYTES || raw[0] !== PART_FRAME_MAGIC) {
    return null;
  }
  if (!verifyWireCrc(raw)) {
    return null;
  }

  const meta = raw[1]!;
  const kind: "single" | "fountain" = (meta & 0x80) !== 0 ? "fountain" : "single";
  const partIndex = (meta >>> 4) & 0x07;
  const partCount = meta & 0x0f;
  const groupId = raw[2]!;
  const flags = raw[3]!;
  const chunkLen = raw[4]!;

  if (
    partCount < 2 ||
    partCount > MAX_FRAME_PARTS ||
    partIndex >= partCount ||
    chunkLen < 1 ||
    chunkLen > PART_MAX_CHUNK
  ) {
    return null;
  }

  return {
    kind,
    groupId,
    flags,
    partIndex,
    partCount,
    chunk: raw.slice(PART_HEADER_BYTES, PART_HEADER_BYTES + chunkLen),
  };
}

interface PendingPartGroup {
  readonly chunks: Array<Uint8Array | undefined>;
  received: number;
}

/**
 * Bounded stateful reassembler for multi-part 64-byte ultrasonic frames.
 * Handles out-of-order and duplicate wire fragments while capping memory usage.
 */
export class AcousticPartReassembler {
  private readonly groups = new Map<string, PendingPartGroup>();
  private readonly maxGroups: number;

  constructor(maxGroups = 16) {
    this.maxGroups = Math.max(1, maxGroups);
  }

  get pendingGroupCount(): number {
    return this.groups.size;
  }

  ingest(raw: Uint8Array): DecodedAcousticFrame | null {
    const part = decodeAcousticPartFrame(raw);
    if (!part) return null;

    const key = `${part.kind}:${part.groupId}:${part.flags}:${part.partCount}`;
    let entry = this.groups.get(key);
    if (!entry) {
      entry = {
        chunks: new Array<Uint8Array | undefined>(part.partCount),
        received: 0,
      };
      this.groups.set(key, entry);
      while (this.groups.size > this.maxGroups) {
        const oldestKey = this.groups.keys().next().value;
        if (oldestKey !== undefined) {
          this.groups.delete(oldestKey);
        }
      }
    }

    if (entry.chunks[part.partIndex] === undefined) {
      entry.chunks[part.partIndex] = part.chunk;
      entry.received += 1;
    }

    if (entry.received < part.partCount) {
      return null;
    }

    this.groups.delete(key);
    let totalLen = 0;
    for (const chunk of entry.chunks) {
      totalLen += chunk!.length;
    }
    const payload = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of entry.chunks) {
      payload.set(chunk!, offset);
      offset += chunk!.length;
    }

    if (part.kind === "fountain") {
      return {
        kind: "fountain",
        frameBytes: STD_FRAME_BYTES,
        payload,
      };
    }
    return {
      kind: "single",
      frameBytes: STD_FRAME_BYTES,
      flags: part.flags,
      payload,
    };
  }

  reset(): void {
    this.groups.clear();
  }
}

interface PendingChunkMessage {
  readonly msgId: number;
  readonly total: number;
  readonly totalLen: number;
  readonly blocks: Array<Uint8Array | undefined>;
  receivedCount: number;
  readonly parities: Map<number, Uint8Array>;
}

/**
 * Bounded peeling reassembler for zero-fragmentation 64-byte acoustic chunks
 * and XOR parity frames. Whenever any stored XOR parity equation has exactly
 * one missing chunk, it recovers that chunk immediately and iterates for
 * cascading recovery.
 */
export class AcousticChunkAssembler {
  private readonly messages = new Map<string, PendingChunkMessage>();
  private readonly maxMessages: number;

  constructor(maxMessages = 8) {
    this.maxMessages = Math.max(1, maxMessages);
  }

  get activeMessageCount(): number {
    return this.messages.size;
  }

  ingest(raw64: Uint8Array): AcousticChunkEvent | null {
    if (raw64.length !== STD_FRAME_BYTES || !verifyWireCrc(raw64)) {
      return null;
    }
    const parsed = parseChunkWireHeader(raw64);
    if (!parsed) return null;

    const key = `${parsed.msgId}:${parsed.total}:${parsed.totalLen}`;
    let state = this.messages.get(key);
    if (!state) {
      state = {
        msgId: parsed.msgId,
        total: parsed.total,
        totalLen: parsed.totalLen,
        blocks: new Array<Uint8Array | undefined>(parsed.total),
        receivedCount: 0,
        parities: new Map(),
      };
      this.messages.set(key, state);
      while (this.messages.size > this.maxMessages) {
        const oldestKey = this.messages.keys().next().value;
        if (oldestKey !== undefined) {
          this.messages.delete(oldestKey);
        }
      }
    } else {
      // Refresh LRU insertion order
      this.messages.delete(key);
      this.messages.set(key, state);
    }

    if (parsed.type === "data") {
      if (state.blocks[parsed.idx] === undefined) {
        state.blocks[parsed.idx] = parsed.block;
        state.receivedCount += 1;
      }
    } else if (!state.parities.has(parsed.mask)) {
      state.parities.set(parsed.mask, parsed.xorBlock);
    }

    // Iterative XOR peeling recovery
    let recoveredAny = true;
    while (recoveredAny && state.receivedCount < state.total) {
      recoveredAny = false;
      for (const [mask, xorBlock] of state.parities) {
        let missingIdx = -1;
        let missingCount = 0;
        for (let bit = 0; bit < state.total; bit++) {
          if ((mask & (1 << bit)) !== 0 && state.blocks[bit] === undefined) {
            missingIdx = bit;
            missingCount += 1;
            if (missingCount > 1) break;
          }
        }
        if (missingCount === 0) {
          state.parities.delete(mask);
        } else if (missingCount === 1) {
          const recovered = xorBlock.slice();
          for (let bit = 0; bit < state.total; bit++) {
            if ((mask & (1 << bit)) !== 0 && bit !== missingIdx) {
              const known = state.blocks[bit]!;
              for (let b = 0; b < CHUNK_DATA_BYTES; b++) {
                recovered[b] = recovered[b]! ^ known[b]!;
              }
            }
          }
          state.blocks[missingIdx] = recovered;
          state.receivedCount += 1;
          state.parities.delete(mask);
          recoveredAny = true;
        }
      }
    }

    if (state.receivedCount === state.total) {
      this.messages.delete(key);
      const data = new Uint8Array(state.totalLen);
      let offset = 0;
      for (let i = 0; i < state.total; i++) {
        const take = Math.min(CHUNK_DATA_BYTES, state.totalLen - offset);
        data.set(state.blocks[i]!.subarray(0, take), offset);
        offset += take;
      }
      return { kind: "complete", msgId: state.msgId, data };
    }

    return {
      kind: "progress",
      msgId: state.msgId,
      received: state.receivedCount,
      total: state.total,
    };
  }

  reset(): void {
    this.messages.clear();
  }
}

/**
 * Strictly validate and unpack a fixed-length ultrasonic frame (32 B, 64 B, or
 * concatenated 2×64 B multi-part frames).
 * Returns `null` on wrong length, unknown magic, invalid length field, or CRC mismatch.
 */
export function decodeAcousticFrame(raw: Uint8Array): DecodedAcousticFrame | null {
  if (raw.length === ACK_FRAME_BYTES) {
    return decodeAcousticAckFrame(raw);
  }

  if (
    raw.length > STD_FRAME_BYTES &&
    raw.length % STD_FRAME_BYTES === 0 &&
    raw.length <= STD_FRAME_BYTES * MAX_FRAME_PARTS
  ) {
    const reassembler = new AcousticPartReassembler(1);
    let completed: DecodedAcousticFrame | null = null;
    for (let off = 0; off < raw.length; off += STD_FRAME_BYTES) {
      const slice = raw.subarray(off, off + STD_FRAME_BYTES);
      if (!decodeAcousticPartFrame(slice)) {
        return null;
      }
      completed = reassembler.ingest(slice);
    }
    return completed;
  }

  if (raw.length !== SHORT_FRAME_BYTES && raw.length !== STD_FRAME_BYTES) {
    return null;
  }

  const magic = raw[0]!;
  const expectedCrc = readU32BE(raw, raw.length - 4);
  const actualCrc = computeCrc32(raw.subarray(0, raw.length - 4));
  if (expectedCrc !== actualCrc) {
    return null;
  }

  if (magic === SHORT_SINGLE_MAGIC && raw.length === SHORT_FRAME_BYTES) {
    const flags = raw[1]!;
    const len = raw[2]!;
    if (len < 1 || len > SHORT_MAX_PAYLOAD) return null;
    return {
      kind: "single",
      frameBytes: SHORT_FRAME_BYTES,
      flags,
      payload: raw.slice(3, 3 + len),
    };
  }

  if (magic === STD_SINGLE_MAGIC && raw.length === STD_FRAME_BYTES) {
    const flags = raw[1]!;
    const len = raw[2]!;
    if (len < 1 || len > STD_SINGLE_DIRECT_MAX) return null;
    return {
      kind: "single",
      frameBytes: STD_FRAME_BYTES,
      flags,
      payload: raw.slice(3, 3 + len),
    };
  }

  if (magic === STD_FOUNTAIN_MAGIC && raw.length === STD_FRAME_BYTES) {
    const len = raw[1]!;
    if (len < 1 || len > STD_FOUNTAIN_DIRECT_MAX) return null;
    return {
      kind: "fountain",
      frameBytes: STD_FRAME_BYTES,
      payload: raw.slice(2, 2 + len),
    };
  }

  if (magic === SHORT_TEXT_MAGIC && raw.length === SHORT_FRAME_BYTES) {
    const flags = raw[1]!;
    const len = raw[2]!;
    if ((flags & ~0x01) !== 0 || len < 1 || len > COMPACT_TEXT_SHORT_MAX) return null;
    return {
      kind: "compact-text",
      frameBytes: SHORT_FRAME_BYTES,
      compressed: (flags & 0x01) !== 0,
      payload: raw.slice(3, 3 + len),
    };
  }

  if (magic === STD_TEXT_MAGIC && raw.length === STD_FRAME_BYTES) {
    const flags = raw[1]!;
    const len = raw[2]!;
    if ((flags & ~0x01) !== 0 || len < 1 || len > COMPACT_TEXT_MAX_BYTES) return null;
    return {
      kind: "compact-text",
      frameBytes: STD_FRAME_BYTES,
      compressed: (flags & 0x01) !== 0,
      payload: raw.slice(3, 3 + len),
    };
  }

  if ((magic === CHUNK_FRAME_MAGIC || magic === PARITY_FRAME_MAGIC) && raw.length === STD_FRAME_BYTES) {
    if (!parseChunkWireHeader(raw)) return null;
    return {
      kind: "chunk",
      frameBytes: STD_FRAME_BYTES,
      payload: raw.slice(),
    };
  }

  return null;
}
