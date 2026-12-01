import type { PayloadKind, TextSubkind } from "../core/protocol/types";

export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const WARN_MESSAGE_BYTES = 512 * 1024;
export const ACOUSTIC_MAX_BYTES = 4 * 1024;
export const COMPRESS_THRESHOLD_BYTES = 400 * 1024;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Defense-in-depth for a sender-controlled download name: strip path segments,
 * control characters and reserved characters, cap the length, and keep a fallback.
 */
export function safeFileName(name: string, fallback = "sonicdrop-download"): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const noControls = Array.from(base)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("");
  const cleaned = noControls
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .slice(0, 180);
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(2)} MB`;
}

/** Compact Chinese duration, e.g. 0.5 秒 / 1 分 08 秒 / 42 秒. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 秒";
  if (seconds < 1) return `${seconds.toFixed(1)} 秒`;
  const total = Math.round(seconds);
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return `${minutes} 分 ${String(rest).padStart(2, "0")} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${String(minutes % 60).padStart(2, "0")} 分`;
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const delta = Math.max(0, now - timestamp);
  if (delta < 60_000) return "刚刚";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`;
  if (delta < 7 * 86_400_000) return `${Math.floor(delta / 86_400_000)} 天前`;
  try {
    return new Date(timestamp).toLocaleDateString("zh-CN", {
      month: "numeric",
      day: "numeric",
    });
  } catch {
    return new Date(timestamp).toISOString().slice(0, 10);
  }
}

export function extensionForMime(mime: string): string {
  if (!mime) return "bin";
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "text/plain") return "txt";
  if (mime === "application/pdf") return "pdf";
  if (mime === "application/zip") return "zip";
  const subtype = mime.split("/")[1]?.split(";")[0];
  return subtype && /^[a-z0-9.+-]+$/i.test(subtype) ? subtype : "bin";
}

export function kindLabel(kind: PayloadKind): string {
  switch (kind) {
    case "text":
      return "文本";
    case "image":
      return "图片";
    case "file":
      return "文件";
    case "bundle":
      return "多文件打包";
  }
}

export function subkindLabel(subkind: TextSubkind): string {
  switch (subkind) {
    case "url":
      return "链接 URL";
    case "otp":
      return "验证码";
    case "json":
      return "JSON";
    case "code":
      return "代码片段";
    case "text":
      return "纯文本";
  }
}

export function kindFromMime(mime: string): PayloadKind {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("text/") || mime === "application/json") return "text";
  return "file";
}

/** Check that a string is a safe http/https URL before rendering an open-link action. */
export function isSafeHttpUrl(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/** Copy bytes into a standalone ArrayBuffer so Blob construction is safe. */
export function bytesToBlob(data: Uint8Array, mime: string): Blob {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return new Blob([copy.buffer], { type: mime || "application/octet-stream" });
}

export function decodeUtf8(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(data);
  } catch {
    return "";
  }
}

export function randomId(prefix = "id"): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* ignore */
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export function formatMicError(error: unknown): string {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name)
      : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "麦克风权限被拒绝。请在浏览器设置中允许本页使用麦克风后重试。";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "未找到麦克风设备。请连接麦克风或改用光码传输。";
    case "NotReadableError":
    case "TrackStartError":
      return "麦克风正被其他应用占用，请关闭占用麦克风的应用后重试。";
    case "OverconstrainedError":
      return "麦克风不支持所需音频采样率，请更换设备或改用光码传输。";
    default: {
      const message =
        typeof error === "object" && error !== null && "message" in error
          ? String((error as { message?: unknown }).message)
          : "";
      return message || "无法启动麦克风，请检查权限与设备后重试。";
    }
  }
}

export function formatCameraError(error: unknown): string {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name)
      : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "相机权限被拒绝。请在浏览器设置中允许摄像头，且确保页面通过 HTTPS 或 localhost 打开。";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "未找到摄像头。请连接摄像头或改用无声声波传输。";
    case "NotReadableError":
    case "TrackStartError":
      return "摄像头正被其他应用占用，请关闭后重试。";
    case "OverconstrainedError":
      return "摄像头不支持所需参数，请尝试切换镜头或更换设备。";
    default: {
      const message =
        typeof error === "object" && error !== null && "message" in error
          ? String((error as { message?: unknown }).message)
          : "";
      return message || "无法启动相机，请检查权限与设备后重试。";
    }
  }
}

export function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const touchMac = /Macintosh/.test(ua) && typeof document !== "undefined" && "ontouchend" in document;
  return /iPad|iPhone|iPod/.test(ua) || touchMac;
}

export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const standaloneMedia =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches;
    const navigatorStandalone = Boolean(
      (navigator as Navigator & { standalone?: boolean }).standalone,
    );
    return standaloneMedia || navigatorStandalone;
  } catch {
    return false;
  }
}

/**
 * Parse PWA `share_target` query parameters (`?title=&text=&url=`) on startup
 * and strip them cleanly from the address bar via `history.replaceState`.
 */
export function consumeShareTargetQuery(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(window.location.href);
    const title = url.searchParams.get("title")?.trim() ?? "";
    const text = url.searchParams.get("text")?.trim() ?? "";
    const sharedUrl = url.searchParams.get("url")?.trim() ?? "";
    if (!title && !text && !sharedUrl) return null;

    url.searchParams.delete("title");
    url.searchParams.delete("text");
    url.searchParams.delete("url");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);

    const parts: string[] = [];
    if (title && title !== text && title !== sharedUrl) parts.push(title);
    if (text && text !== sharedUrl) parts.push(text);
    if (sharedUrl && !text.includes(sharedUrl)) parts.push(sharedUrl);
    return parts.join("\n").trim() || null;
  } catch {
    return null;
  }
}
