import CRC32 from "crc-32";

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

/** Non-zero magic byte for 32-byte single-frame bursts. */
export const SHORT_SINGLE_MAGIC = 0x53; // 'S'
/** Non-zero magic byte for 64-byte single-frame bursts. */
export const STD_SINGLE_MAGIC = 0x54; // 'T'
/** Non-zero magic byte for 64-byte single-part RaptorQ fountain droplets. */
export const STD_FOUNTAIN_MAGIC = 0x52; // 'R'
/** Non-zero magic byte for 64-byte multi-part ultrasonic fragment frames. */
export const PART_FRAME_MAGIC = 0x50; // 'P'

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

export type AcousticFrameInput =
  | { readonly kind: "single"; readonly payload: Uint8Array; readonly flags?: number }
  | { readonly kind: "fountain"; readonly payload: Uint8Array };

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
    };

export interface DecodedAcousticPart {
  readonly kind: "single" | "fountain";
  readonly groupId: number;
  readonly flags: number;
  readonly partIndex: number;
  readonly partCount: number;
  readonly chunk: Uint8Array;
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

/** Unified frame encoder for single-frame bursts and RaptorQ fountain droplets. */
export function encodeAcousticFrame(input: AcousticFrameInput): Uint8Array {
  if (input.kind === "single") {
    return encodeSingleAcousticFrame(input.payload, input.flags ?? 0);
  }
  return encodeFountainAcousticFrame(input.payload);
}

/** Split an encoded acoustic frame buffer into its individual `<= 64 B` wire frames. */
export function splitAcousticWireFrames(encoded: Uint8Array): Uint8Array[] {
  if (encoded.length === SHORT_FRAME_BYTES || encoded.length === STD_FRAME_BYTES) {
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

/**
 * Strictly validate and unpack a fixed-length ultrasonic frame (32 B, 64 B, or
 * concatenated 2×64 B multi-part frames).
 * Returns `null` on wrong length, unknown magic, invalid length field, or CRC mismatch.
 */
export function decodeAcousticFrame(raw: Uint8Array): DecodedAcousticFrame | null {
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

  return null;
}
