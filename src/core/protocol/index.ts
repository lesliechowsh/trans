/**
 * SonicDrop link layer (protocol).
 *
 * Pure TypeScript: no DOM APIs and no Node Buffer. Safe to run in a Web Worker.
 * See `docs/CONTRACTS.md` ("Link layer (protocol)") for the authoritative wire format.
 */

export {
  PROTOCOL,
  FRAME_CAPACITY,
  FLAG_MANIFEST,
  PROTOCOL_VERSION,
  MAX_CHUNKS,
  buildPacket,
  parsePacket,
} from "./packet";

export { sha256Hex, utf8Encode, utf8Decode } from "./codec";

export { OutgoingMessage, INLINE_TEXT_LIMIT } from "./message";
export type { OutgoingTextOptions, OutgoingBytesMeta } from "./message";

export { IncomingAssembler } from "./assembler";

export type {
  Manifest,
  IncomingMessage,
  IngestEvent,
  IngestErrorReason,
  ParsedPacket,
} from "./types";
