/**
 * SonicDrop protocol core utilities and shared contract types.
 *
 * Pure TypeScript: no DOM APIs and no Node Buffer. Safe to run in a Web Worker.
 */

export {
  sha256Bytes,
  sha256Hex,
  constantTimeEqual,
  utf8Encode,
  utf8Decode,
  utf8DecodeStrict,
  bytesToHex,
} from "./codec";

export type {
  PayloadKind,
  TextSubkind,
  PayloadMetadata,
  DecodedFileEntry,
  DecodedPayload,
  TransportKind,
  TransportAdvice,
  AcousticProfileId,
  OpticalDensityId,
  TransferPhase,
  TransferProgress,
  Manifest,
  IncomingMessage,
  IngestEvent,
  IngestErrorReason,
  ParsedPacket,
} from "./types";
