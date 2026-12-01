import { unzipSync, zipSync, type Zippable } from "fflate";
import type { DecodedFileEntry } from "../protocol/types";
import { isIncompressibleMime } from "./compress";

/** Hard ceiling on total extracted bytes across a bundle (16 MiB). */
export const MAX_BUNDLE_EXTRACTED_BYTES = 16 * 1024 * 1024;

/** Hard ceiling on number of files in a single bundle archive. */
export const MAX_BUNDLE_FILES = 1000;

const MAX_SAFE_PATH_LENGTH = 255;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/typescript",
  csv: "text/csv",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  pdf: "application/pdf",
  zip: "application/zip",
};

export interface BundleFileInput {
  name: string;
  data: Uint8Array;
  mime?: string;
}

export interface UnbundleOptions {
  maxTotalBytes?: number;
  maxFiles?: number;
}

export class BundleLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleLimitError";
  }
}

/**
 * Sanitize an untrusted file path/name for safe archiving and extraction.
 *
 * Strips path traversal (`..`, `.`), leading slashes, Windows drive prefixes,
 * ASCII control characters (including NUL), and filesystem-hostile punctuation.
 */
export function safeFileName(rawName: string): string {
  // Remove ASCII control chars (0x00..0x1f and 0x7f).
  let cleaned = "";
  for (let i = 0; i < rawName.length; i++) {
    const code = rawName.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += rawName[i]!;
    }
  }

  const rawSegments = cleaned.split(/[/\\]+/);
  const safeSegments: string[] = [];

  for (const segment of rawSegments) {
    const withoutDrive = segment.replace(/^[A-Za-z]:/, "");
    const stripped = withoutDrive.replace(/[<>:"|?*]/g, "").trim();
    if (stripped.length === 0 || /^\.+$/.test(stripped)) {
      continue;
    }
    safeSegments.push(stripped);
  }

  if (safeSegments.length === 0) {
    return "file";
  }

  const joined = safeSegments.join("/");
  if (joined.length <= MAX_SAFE_PATH_LENGTH) {
    return joined;
  }

  const dotIdx = joined.lastIndexOf(".");
  const slashIdx = joined.lastIndexOf("/");
  if (dotIdx > slashIdx + 1 && joined.length - dotIdx <= 16) {
    const ext = joined.slice(dotIdx);
    return joined.slice(0, MAX_SAFE_PATH_LENGTH - ext.length) + ext;
  }
  return joined.slice(0, MAX_SAFE_PATH_LENGTH);
}

function dedupePath(name: string, usedLower: Set<string>): string {
  if (!usedLower.has(name.toLowerCase())) {
    usedLower.add(name.toLowerCase());
    return name;
  }

  const slashIdx = name.lastIndexOf("/");
  const dotIdx = name.lastIndexOf(".");
  const hasExt = dotIdx > slashIdx + 1;
  const stem = hasExt ? name.slice(0, dotIdx) : name;
  const ext = hasExt ? name.slice(dotIdx) : "";

  let counter = 2;
  let candidate = `${stem}-${counter}${ext}`;
  while (usedLower.has(candidate.toLowerCase())) {
    counter += 1;
    candidate = `${stem}-${counter}${ext}`;
  }
  usedLower.add(candidate.toLowerCase());
  return candidate;
}

export function inferMimeFromName(name: string): string | undefined {
  const slashIdx = name.lastIndexOf("/");
  const dotIdx = name.lastIndexOf(".");
  if (dotIdx <= slashIdx + 1 || dotIdx === name.length - 1) return undefined;
  const ext = name.slice(dotIdx + 1).toLowerCase();
  return EXT_TO_MIME[ext];
}

/**
 * Bundle multiple files into a single ZIP archive using `fflate`.
 * Already-compressed file types are stored without re-deflating.
 */
export function bundleFiles(files: readonly BundleFileInput[]): Uint8Array {
  if (files.length === 0) {
    throw new RangeError("bundleFiles requires at least one file");
  }
  if (files.length > MAX_BUNDLE_FILES) {
    throw new BundleLimitError(`Too many files in bundle (${files.length} > ${MAX_BUNDLE_FILES})`);
  }

  const usedLower = new Set<string>();
  const archive: Zippable = {};

  for (const file of files) {
    const safeName = dedupePath(safeFileName(file.name), usedLower);
    const level: 0 | 6 = isIncompressibleMime(file.mime ?? inferMimeFromName(safeName)) ? 0 : 6;
    archive[safeName] = [file.data, { level }];
  }

  return zipSync(archive);
}

/**
 * Safely extract a ZIP archive with path-traversal sanitization and hard limits
 * on file count and total extracted bytes (defending against ZIP bombs).
 */
export function unbundleFiles(
  zipBytes: Uint8Array,
  opts: UnbundleOptions = {},
): DecodedFileEntry[] {
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_BUNDLE_EXTRACTED_BYTES;
  const maxFiles = opts.maxFiles ?? MAX_BUNDLE_FILES;

  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) {
    throw new RangeError("maxTotalBytes must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) {
    throw new RangeError("maxFiles must be a positive safe integer");
  }

  let declaredCount = 0;
  let declaredBytes = 0;

  const unzipped = unzipSync(zipBytes, {
    filter(file) {
      if (file.name.endsWith("/") && file.originalSize === 0) {
        return false;
      }
      declaredCount += 1;
      if (declaredCount > maxFiles) {
        throw new BundleLimitError(`Bundle exceeds file limit (${declaredCount} > ${maxFiles})`);
      }
      declaredBytes += file.originalSize;
      if (declaredBytes > maxTotalBytes) {
        throw new BundleLimitError(
          `Bundle exceeds extracted size limit (${declaredBytes} > ${maxTotalBytes} bytes)`,
        );
      }
      return true;
    },
  });

  const usedLower = new Set<string>();
  const entries: DecodedFileEntry[] = [];
  let actualTotalBytes = 0;

  for (const [rawPath, data] of Object.entries(unzipped)) {
    actualTotalBytes += data.length;
    if (actualTotalBytes > maxTotalBytes) {
      throw new BundleLimitError(
        `Extracted bundle exceeds size limit (${actualTotalBytes} > ${maxTotalBytes} bytes)`,
      );
    }
    const name = dedupePath(safeFileName(rawPath), usedLower);
    const mime = inferMimeFromName(name);
    entries.push(mime !== undefined ? { name, data, mime } : { name, data });
  }

  return entries;
}
