/**
 * Pure, zero-DOM payload format classifier.
 *
 * Precedence: Magic Bytes > MIME Type > Filename Extension > PayloadKind > Fallback.
 * Works accurately even when OS/browser pickers supply empty or generic
 * `application/octet-stream` MIME types (common for `.heic`, `.md`, `.7z`, `.wasm`).
 */

import type { PayloadKind } from "../protocol/types";

export type FormatCategory =
  | "text"
  | "code"
  | "svg"
  | "jpeg"
  | "png"
  | "webp"
  | "gif"
  | "heic"
  | "bmp"
  | "pdf"
  | "office"
  | "archive"
  | "audio"
  | "video"
  | "wasm"
  | "binary";

export type FormatDetectionSource = "magic" | "mime" | "extension" | "kind" | "fallback";

export interface FormatDescriptor {
  readonly category: FormatCategory;
  readonly mime: string;
  readonly extension: string;
  readonly compressible: boolean;
  readonly isRasterImage: boolean;
  readonly isLosslessJpegCandidate: boolean;
  readonly detectedBy: FormatDetectionSource;
}

export interface FormatInput {
  readonly bytes?: Uint8Array;
  readonly mime?: string;
  readonly name?: string;
  readonly kind?: PayloadKind;
}

interface CategorySpec {
  readonly defaultMime: string;
  readonly defaultExt: string;
  readonly compressible: boolean;
  readonly isRasterImage: boolean;
  readonly isLosslessJpegCandidate: boolean;
}

const CATEGORY_SPECS: Readonly<Record<FormatCategory, CategorySpec>> = {
  text: {
    defaultMime: "text/plain",
    defaultExt: "txt",
    compressible: true,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  code: {
    defaultMime: "text/plain",
    defaultExt: "txt",
    compressible: true,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  svg: {
    defaultMime: "image/svg+xml",
    defaultExt: "svg",
    compressible: true,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  jpeg: {
    defaultMime: "image/jpeg",
    defaultExt: "jpg",
    compressible: false,
    isRasterImage: true,
    isLosslessJpegCandidate: true,
  },
  png: {
    defaultMime: "image/png",
    defaultExt: "png",
    compressible: false,
    isRasterImage: true,
    isLosslessJpegCandidate: false,
  },
  webp: {
    defaultMime: "image/webp",
    defaultExt: "webp",
    compressible: false,
    isRasterImage: true,
    isLosslessJpegCandidate: false,
  },
  gif: {
    defaultMime: "image/gif",
    defaultExt: "gif",
    compressible: false,
    isRasterImage: true,
    isLosslessJpegCandidate: false,
  },
  heic: {
    defaultMime: "image/heic",
    defaultExt: "heic",
    compressible: false,
    isRasterImage: true,
    isLosslessJpegCandidate: false,
  },
  bmp: {
    defaultMime: "image/bmp",
    defaultExt: "bmp",
    compressible: true,
    isRasterImage: true,
    isLosslessJpegCandidate: false,
  },
  pdf: {
    defaultMime: "application/pdf",
    defaultExt: "pdf",
    compressible: false,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  office: {
    defaultMime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    defaultExt: "docx",
    compressible: false,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  archive: {
    defaultMime: "application/zip",
    defaultExt: "zip",
    compressible: false,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  audio: {
    defaultMime: "audio/mpeg",
    defaultExt: "mp3",
    compressible: false,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  video: {
    defaultMime: "video/mp4",
    defaultExt: "mp4",
    compressible: false,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  wasm: {
    defaultMime: "application/wasm",
    defaultExt: "wasm",
    compressible: true,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
  binary: {
    defaultMime: "application/octet-stream",
    defaultExt: "bin",
    compressible: true,
    isRasterImage: false,
    isLosslessJpegCandidate: false,
  },
};

const OFFICE_EXTENSIONS = new Set(["docx", "xlsx", "pptx", "odt", "ods", "odp"]);

const OFFICE_MIMES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
]);

const ARCHIVE_MIMES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/zstd",
  "application/x-xz",
  "application/x-bzip2",
]);

const CODE_MIMES = new Set([
  "application/json",
  "application/javascript",
  "text/javascript",
  "application/typescript",
  "application/xml",
  "text/xml",
  "text/html",
  "text/css",
  "text/csv",
  "application/yaml",
  "application/x-yaml",
]);

const EXT_TO_CATEGORY: Readonly<Record<string, FormatCategory>> = {
  // Text & docs
  txt: "text",
  md: "text",
  markdown: "text",
  log: "text",
  ini: "text",
  rtf: "text",
  // Code & structured data
  ts: "code",
  tsx: "code",
  js: "code",
  jsx: "code",
  mjs: "code",
  cjs: "code",
  json: "code",
  csv: "code",
  yaml: "code",
  yml: "code",
  toml: "code",
  xml: "code",
  html: "code",
  htm: "code",
  css: "code",
  scss: "code",
  sql: "code",
  py: "code",
  go: "code",
  rs: "code",
  java: "code",
  c: "code",
  cpp: "code",
  h: "code",
  sh: "code",
  // Vector & raster images
  svg: "svg",
  jpg: "jpeg",
  jpeg: "jpeg",
  jpe: "jpeg",
  png: "png",
  webp: "webp",
  gif: "gif",
  heic: "heic",
  heif: "heic",
  avif: "heic",
  bmp: "bmp",
  // Documents & containers
  pdf: "pdf",
  docx: "office",
  xlsx: "office",
  pptx: "office",
  odt: "office",
  ods: "office",
  odp: "office",
  zip: "archive",
  gz: "archive",
  tgz: "archive",
  "7z": "archive",
  rar: "archive",
  zst: "archive",
  xz: "archive",
  bz2: "archive",
  apk: "archive",
  jar: "archive",
  // Audio & video
  mp3: "audio",
  ogg: "audio",
  oga: "audio",
  flac: "audio",
  m4a: "audio",
  aac: "audio",
  opus: "audio",
  mp4: "video",
  mov: "video",
  m4v: "video",
  webm: "video",
  mkv: "video",
  // Binary formats
  wasm: "wasm",
};

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif", "avis"]);
const VIDEO_BRANDS = new Set(["isom", "iso2", "mp41", "mp42", "qt  ", "M4V ", "avc1", "3gp4", "3gp5"]);
const AUDIO_BRANDS = new Set(["M4A ", "M4B "]);

function normalizeMime(mime?: string): string {
  if (!mime) return "";
  return mime.split(";")[0]?.trim().toLowerCase() ?? "";
}

function extractExtension(name?: string): string {
  if (!name) return "";
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function matchesBytes(bytes: Uint8Array, offset: number, sig: readonly number[]): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function looksLikeSvg(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const maxScan = Math.min(bytes.length, 512);
  let start = 0;
  // Skip UTF-8 BOM if present
  if (maxScan >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  while (start < maxScan) {
    const b = bytes[start]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      start += 1;
    } else {
      break;
    }
  }
  if (start >= maxScan || bytes[start] !== 0x3c /* '<' */) {
    return false;
  }
  let head = "";
  for (let i = start; i < maxScan; i++) {
    const b = bytes[i]!;
    if (b === 0) return false;
    head += String.fromCharCode(b);
  }
  const lower = head.toLowerCase();
  if (lower.startsWith("<svg")) return true;
  if (lower.startsWith("<?xml") && lower.includes("<svg")) return true;
  return false;
}

function detectByMagic(
  bytes: Uint8Array,
  ext: string,
  mime: string,
): FormatCategory | null {
  if (bytes.length === 0) return null;

  // JPEG: FF D8 FF
  if (matchesBytes(bytes, 0, [0xff, 0xd8, 0xff])) return "jpeg";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (matchesBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    matchesBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    matchesBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return "webp";
  }
  // GIF: GIF87a / GIF89a
  if (
    matchesBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    matchesBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "gif";
  }
  // ISO BMFF (....ftyp<brand>): HEIC / HEIF / AVIF / MP4 / MOV / M4A
  if (bytes.length >= 12 && matchesBytes(bytes, 4, [0x66, 0x74, 0x79, 0x70])) {
    const brand = asciiAt(bytes, 8, 4);
    if (HEIC_BRANDS.has(brand)) return "heic";
    if (VIDEO_BRANDS.has(brand)) return "video";
    if (AUDIO_BRANDS.has(brand)) return "audio";
  }
  // BMP: "BM" + 4 zero reserved bytes in BITMAPFILEHEADER (bytes 6..9) to avoid matching ASCII text
  if (
    bytes.length >= 14 &&
    bytes[0] === 0x42 &&
    bytes[1] === 0x4d &&
    bytes[6] === 0x00 &&
    bytes[7] === 0x00 &&
    bytes[8] === 0x00 &&
    bytes[9] === 0x00
  ) {
    return "bmp";
  }
  // PDF: %PDF-
  if (matchesBytes(bytes, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf";
  // WASM: 00 61 73 6D
  if (matchesBytes(bytes, 0, [0x00, 0x61, 0x73, 0x6d])) return "wasm";
  // ZIP / Office OpenXML / OpenDocument: PK 03 04
  if (matchesBytes(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) {
    if (OFFICE_EXTENSIONS.has(ext) || OFFICE_MIMES.has(mime)) {
      return "office";
    }
    return "archive";
  }
  // GZIP: 1F 8B 08
  if (matchesBytes(bytes, 0, [0x1f, 0x8b, 0x08])) return "archive";
  // 7z: 37 7A BC AF 27 1C
  if (matchesBytes(bytes, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "archive";
  // RAR: Rar!
  if (matchesBytes(bytes, 0, [0x52, 0x61, 0x72, 0x21])) return "archive";
  // Zstd: 28 B5 2F FD
  if (matchesBytes(bytes, 0, [0x28, 0xb5, 0x2f, 0xfd])) return "archive";
  // XZ: FD 37 7A 58 5A 00
  if (matchesBytes(bytes, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return "archive";
  // MP3: ID3 or frame sync FF FB / FF F3
  if (
    matchesBytes(bytes, 0, [0x49, 0x44, 0x33]) ||
    matchesBytes(bytes, 0, [0xff, 0xfb]) ||
    matchesBytes(bytes, 0, [0xff, 0xf3])
  ) {
    return "audio";
  }
  // OGG: OggS
  if (matchesBytes(bytes, 0, [0x4f, 0x67, 0x67, 0x53])) return "audio";
  // FLAC: fLaC
  if (matchesBytes(bytes, 0, [0x66, 0x4c, 0x61, 0x43])) return "audio";
  // WebM / MKV (EBML): 1A 45 DF A3
  if (matchesBytes(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) return "video";
  // SVG text markup
  if (looksLikeSvg(bytes)) return "svg";

  return null;
}

function detectByMime(mime: string): FormatCategory | null {
  if (!mime || mime === "application/octet-stream") return null;
  if (mime === "image/jpeg" || mime === "image/jpg") return "jpeg";
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/heic" || mime === "image/heif" || mime === "image/avif") return "heic";
  if (mime === "image/bmp" || mime === "image/x-ms-bmp") return "bmp";
  if (mime === "image/svg+xml") return "svg";
  if (mime === "application/pdf") return "pdf";
  if (OFFICE_MIMES.has(mime)) return "office";
  if (ARCHIVE_MIMES.has(mime)) return "archive";
  if (mime === "application/wasm") return "wasm";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (CODE_MIMES.has(mime)) return "code";
  if (mime.startsWith("text/")) return "text";
  return null;
}

function buildDescriptor(
  category: FormatCategory,
  detectedBy: FormatDetectionSource,
  inputMime: string,
  inputExt: string,
  overrides?: Partial<Pick<FormatDescriptor, "compressible" | "isRasterImage">>,
): FormatDescriptor {
  const spec = CATEGORY_SPECS[category];
  return {
    category,
    mime: inputMime || spec.defaultMime,
    extension: inputExt || spec.defaultExt,
    compressible: overrides?.compressible ?? spec.compressible,
    isRasterImage: overrides?.isRasterImage ?? spec.isRasterImage,
    isLosslessJpegCandidate: spec.isLosslessJpegCandidate,
    detectedBy,
  };
}

/**
 * Classify a payload's true format using strict precedence:
 *   Magic Bytes > MIME > Filename Extension > PayloadKind > Fallback.
 */
export function classifyFormat(input: FormatInput): FormatDescriptor {
  const mime = normalizeMime(input.mime);
  const ext = extractExtension(input.name);

  if (input.bytes && input.bytes.length > 0) {
    const byMagic = detectByMagic(input.bytes, ext, mime);
    if (byMagic !== null) {
      return buildDescriptor(byMagic, "magic", mime, ext);
    }
  }

  const byMime = detectByMime(mime);
  if (byMime !== null) {
    return buildDescriptor(byMime, "mime", mime, ext);
  }

  if (ext && Object.prototype.hasOwnProperty.call(EXT_TO_CATEGORY, ext)) {
    return buildDescriptor(EXT_TO_CATEGORY[ext]!, "extension", mime, ext);
  }

  if (input.kind === "text") {
    return buildDescriptor("text", "kind", mime, ext);
  }
  if (input.kind === "bundle") {
    return buildDescriptor("archive", "kind", mime, ext);
  }
  if (input.kind === "image") {
    // Unknown raster image format without magic/mime/ext: keep lossy policy safe.
    return buildDescriptor("binary", "kind", mime, ext, {
      compressible: false,
      isRasterImage: true,
    });
  }

  return buildDescriptor("binary", "fallback", mime, ext);
}
