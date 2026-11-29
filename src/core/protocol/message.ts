import { sha256Hex, utf8Encode } from "./codec";
import { buildPacket, FLAG_MANIFEST, MAX_CHUNKS, PROTOCOL } from "./packet";
import type { Manifest } from "./types";

/** Text whose UTF-8 encoding is at most this many bytes travels inline in the manifest. */
export const INLINE_TEXT_LIMIT = 1000;

const DEFAULT_TEXT_NAME = "clipboard.txt";
const DEFAULT_TEXT_MIME = "text/plain";
const DEFAULT_REPEAT_MANIFEST_EVERY = 24;

export interface OutgoingTextOptions {
  name?: string;
  /** Deterministic override for tests; defaults to a random non-zero u32. */
  msgId?: number;
  /** Deterministic override for tests; defaults to Date.now(). */
  createdAt?: number;
}

export interface OutgoingBytesMeta {
  name: string;
  mime: string;
  /** Deterministic override for tests; defaults to a random non-zero u32. */
  msgId?: number;
  /** Deterministic override for tests; defaults to Date.now(). */
  createdAt?: number;
}

function randomU32(): number {
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    webCrypto.getRandomValues(buf);
    return buf[0]!;
  }
  return Math.floor(Math.random() * 0x1_0000_0000) >>> 0;
}

function randomNonZeroMsgId(): number {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = randomU32();
    if (candidate !== 0) return candidate;
  }
  // Probability of reaching this is ~2^-256; keep the value valid and deterministic.
  return 1;
}

function resolveMsgId(override: number | undefined): number {
  if (override === undefined) return randomNonZeroMsgId();
  if (!Number.isInteger(override) || override < 1 || override > 0xffffffff) {
    throw new RangeError(`msgId override must be a non-zero u32, got ${String(override)}`);
  }
  return override >>> 0;
}

function resolveCreatedAt(override: number | undefined): number {
  if (override === undefined) return Date.now();
  if (!Number.isSafeInteger(override) || override < 0) {
    throw new RangeError(`createdAt override must be a non-negative safe integer`);
  }
  return override;
}

function splitIntoChunks(data: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += PROTOCOL.maxPayload) {
    chunks.push(data.slice(offset, Math.min(offset + PROTOCOL.maxPayload, data.length)));
  }
  return chunks;
}

function chunkCountForSize(size: number): number {
  return size === 0 ? 0 : Math.ceil(size / PROTOCOL.maxPayload);
}

function encodeManifest(manifest: Manifest): Uint8Array {
  const bytes = utf8Encode(JSON.stringify(manifest));
  if (bytes.length > PROTOCOL.maxPayload) {
    throw new RangeError(
      `manifest payload is ${bytes.length} bytes; maximum is ${PROTOCOL.maxPayload} (shorten the name/mime)`,
    );
  }
  return bytes;
}

/**
 * An immutable-by-convention outgoing message: manifest + data packets built exactly
 * once. Packet order is manifest first, then chunks 0..N-1.
 */
export class OutgoingMessage {
  readonly manifest: Manifest;
  private readonly manifestPacket: Uint8Array;
  private readonly dataPackets: Uint8Array[];

  private constructor(
    manifest: Manifest,
    manifestPacket: Uint8Array,
    dataPackets: Uint8Array[],
  ) {
    this.manifest = manifest;
    this.manifestPacket = manifestPacket;
    this.dataPackets = dataPackets;
  }

  /**
   * Build a text message. UTF-8 size <= 1000 bytes is sent inline in the manifest
   * (chunks = 0); larger text is chunked byte-for-byte with kind 'text'.
   */
  static async fromText(
    text: string,
    opts: OutgoingTextOptions = {},
  ): Promise<OutgoingMessage> {
    if (typeof text !== "string") throw new TypeError("text must be a string");
    if (opts.name !== undefined && typeof opts.name !== "string") {
      throw new TypeError("name must be a string");
    }

    const bytes = utf8Encode(text);
    if (bytes.length > PROTOCOL.maxMessageBytes) {
      throw new RangeError(
        `text is ${bytes.length} UTF-8 bytes; maximum is ${PROTOCOL.maxMessageBytes}`,
      );
    }

    const msgId = resolveMsgId(opts.msgId);
    const createdAt = resolveCreatedAt(opts.createdAt);
    const name = opts.name ?? DEFAULT_TEXT_NAME;

    // Inline is an optimization: only use it when the *encoded JSON* manifest
    // fits, not merely when the UTF-8 text is short. Quotes/backslashes/newlines
    // and control characters expand under JSON escaping, so a 561-byte string
    // can outgrow the 1317-byte slot. Fall back to chunking when it does.
    const buildManifest = (inline: boolean): Manifest => {
      const manifest: Manifest = {
        v: 1,
        msgId,
        kind: "text",
        name,
        mime: DEFAULT_TEXT_MIME,
        size: bytes.length,
        chunks: inline ? 0 : chunkCountForSize(bytes.length),
        sha256: sha256Hex(bytes),
        createdAt,
      };
      if (inline) manifest.text = text;
      return manifest;
    };

    let inline = bytes.length <= INLINE_TEXT_LIMIT;
    let manifest = buildManifest(inline);
    if (inline) {
      try {
        encodeManifest(manifest);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        inline = false;
        manifest = buildManifest(false);
      }
    }

    return OutgoingMessage.create(manifest, inline ? [] : splitIntoChunks(bytes));
  }

  /** Build a file/image message. Empty content is a manifest-only message (chunks = 0). */
  static async fromBytes(
    kind: "file" | "image",
    data: Uint8Array,
    meta: OutgoingBytesMeta,
  ): Promise<OutgoingMessage> {
    if (kind !== "file" && kind !== "image") {
      throw new TypeError(`kind must be 'file' or 'image', got ${String(kind)}`);
    }
    if (!(data instanceof Uint8Array)) throw new TypeError("data must be a Uint8Array");
    if (meta === null || typeof meta !== "object") {
      throw new TypeError("meta must be an object with name and mime");
    }
    if (typeof meta.name !== "string") throw new TypeError("meta.name must be a string");
    if (typeof meta.mime !== "string") throw new TypeError("meta.mime must be a string");
    if (data.length > PROTOCOL.maxMessageBytes) {
      throw new RangeError(
        `content is ${data.length} bytes; maximum is ${PROTOCOL.maxMessageBytes}`,
      );
    }

    const msgId = resolveMsgId(meta.msgId);
    const createdAt = resolveCreatedAt(meta.createdAt);
    const chunks = chunkCountForSize(data.length);

    const manifest: Manifest = {
      v: 1,
      msgId,
      kind,
      name: meta.name,
      mime: meta.mime,
      size: data.length,
      chunks,
      sha256: sha256Hex(data),
      createdAt,
    };

    return OutgoingMessage.create(manifest, splitIntoChunks(data));
  }

  private static create(
    manifest: Manifest,
    dataChunks: Uint8Array[],
  ): OutgoingMessage {
    if (dataChunks.length !== manifest.chunks) {
      throw new Error("internal error: chunk count does not match manifest");
    }
    if (manifest.chunks > MAX_CHUNKS) {
      throw new RangeError("internal error: too many chunks");
    }

    const manifestPacket = buildPacket({
      msgId: manifest.msgId,
      seq: 0,
      total: 0,
      flags: FLAG_MANIFEST,
      payload: encodeManifest(manifest),
    });
    const dataPackets = dataChunks.map((chunk, seq) =>
      buildPacket({
        msgId: manifest.msgId,
        seq,
        total: manifest.chunks,
        flags: 0,
        payload: chunk,
      }),
    );
    return new OutgoingMessage(manifest, manifestPacket, dataPackets);
  }

  /** Logical packet order: manifest first, then data chunks 0..N-1. */
  packets(): Uint8Array[] {
    return [this.manifestPacket, ...this.dataPackets];
  }

  /**
   * One playback cycle: the manifest, then all data packets, with the manifest
   * re-inserted before every group of `repeatManifestEvery` data packets (and always
   * at the start). For `chunks = 0` the cycle is just the manifest.
   *
   * The returned array is one cycle; the player loops it. Every data packet appears
   * exactly once and any gap between manifests is at most `repeatManifestEvery`
   * data packets, including across the loop boundary.
   */
  schedule(opts: { repeatManifestEvery?: number } = {}): Uint8Array[] {
    const every = opts.repeatManifestEvery ?? DEFAULT_REPEAT_MANIFEST_EVERY;
    if (!Number.isInteger(every) || every < 1 || every > 0xffff) {
      throw new RangeError(
        `repeatManifestEvery must be an integer in [1, 65535], got ${String(every)}`,
      );
    }

    const order: Uint8Array[] = [this.manifestPacket];
    for (let i = 0; i < this.dataPackets.length; i++) {
      order.push(this.dataPackets[i]!);
      const isLast = i === this.dataPackets.length - 1;
      if (!isLast && (i + 1) % every === 0) {
        order.push(this.manifestPacket);
      }
    }
    return order;
  }
}
