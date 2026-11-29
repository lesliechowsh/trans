/**
 * Shared types for the SonicDrop link layer.
 *
 * These mirror `docs/CONTRACTS.md` exactly; keep them in sync with the contract.
 */

/** Manifest carried in the payload of a manifest packet (UTF-8 JSON on the wire). */
export interface Manifest {
  v: 1 | 2;
  /** Matches the packet header msgId. */
  msgId: number;
  kind: "text" | "file" | "image";
  /** Display filename, e.g. "clipboard.txt". */
  name: string;
  /** MIME type, e.g. "text/plain", "image/png". */
  mime: string;
  /** Content byte length. */
  size: number;
  /** Number of data packets (v1) or fountain symbols (v2); 0 for inline/empty. */
  chunks: number;
  /** Lowercase hex SHA-256 of the content bytes. */
  sha256: string;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Only when kind === 'text' and the UTF-8 size is <= 1000 bytes. */
  text?: string;
  /** Present for v2 (RFC 6330 fountain) messages; absent for v1 chunked messages. */
  fountain?: {
    /** Content byte length handed to RaptorQ (same as `size`). */
    transferLength: number;
    /** RaptorQ symbol size; encoding packets are mtu + 4 bytes. */
    mtu: number;
    /** Number of encoded symbols in one schedule cycle. */
    symbols: number;
    /** Source symbols K: enough distinct encoding symbols reconstructs. */
    sourceSymbols: number;
  };
}

export interface IncomingMessage {
  manifest: Manifest;
  data: Uint8Array;
}

export type IngestErrorReason =
  | "bad-packet"
  | "hash-mismatch"
  | "invalid-manifest"
  | "too-large";

export type IngestEvent =
  | { kind: "manifest"; manifest: Manifest }
  | { kind: "progress"; msgId: number; received: number; total: number }
  | { kind: "complete"; message: IncomingMessage }
  | { kind: "duplicate"; msgId: number; seq: number }
  | { kind: "error"; msgId: number | null; reason: IngestErrorReason };

/** Decoded form of a wire packet. */
export interface ParsedPacket {
  msgId: number;
  seq: number;
  total: number;
  flags: number;
  payload: Uint8Array;
}
