import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ClipboardPaste,
  FilePlus2,
  ImagePlus,
  Loader2,
  Play,
  QrCode,
  Square,
  X,
} from "lucide-react";
import * as engine from "../engine";
import { useAppStore } from "../store";
import type {
  LightSendController,
  OpticalProgress,
  PreparedMessage,
} from "../types";
import {
  COMPRESS_THRESHOLD_BYTES,
  MAX_MESSAGE_BYTES,
  WARN_MESSAGE_BYTES,
  formatBytes,
  formatDuration,
  kindLabel,
} from "../util";
import { KindIcon, ProgressBar, StatusPill } from "./ui";

interface CompressNote {
  originalSize: number;
  size: number;
}

const FPS_VALUES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

export function LightSend() {
  const pushToast = useAppStore((state) => state.pushToast);
  const autoCompress = useAppStore((state) => state.settings.autoCompress);

  const [text, setText] = useState("");
  const [fps, setFps] = useState(6);
  const [prepared, setPrepared] = useState<PreparedMessage | null>(null);
  // Mirror for unmount cleanup so it does not depend on `prepared` in deps.
  const preparedRef = useRef<PreparedMessage | null>(null);
  useEffect(() => {
    preparedRef.current = prepared;
  }, [prepared]);
  const [compressNote, setCompressNote] = useState<CompressNote | null>(null);
  const [progress, setProgress] = useState<OpticalProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<LightSendController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  const duration = prepared ? engine.estimateOpticalDuration(prepared.scheduledCount, fps) : 0;
  const textBytes = useMemo(() => new TextEncoder().encode(text).byteLength, [text]);

  const stopController = useCallback(() => {
    try {
      controllerRef.current?.stop();
    } catch {
      /* ignore */
    }
    controllerRef.current = null;
    setRunning(false);
  }, []);

  useEffect(() => {
    return () => {
      try {
        controllerRef.current?.stop();
      } catch {
        /* ignore */
      }
      controllerRef.current = null;
      // Leaving the light tab must release the prepared payload too; otherwise
      // the engine registry holds its packets for the rest of the session.
      if (preparedRef.current) engine.forget(preparedRef.current);
    };
  }, []);

  useEffect(() => {
    if (running) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    void engine.renderQrPlaceholder(canvas).catch(() => undefined);
  }, [running]);

  const startWith = useCallback(
    (message: PreparedMessage, nextFps: number) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        setError("二维码画布尚未就绪，请稍后重试。");
        return;
      }
      stopController();
      if (prepared && prepared.id !== message.id) engine.forget(prepared);
      setPrepared(message);
      setError(null);
      setProgress(null);
      setStopped(false);
      try {
        const controller = engine.startLightSend(canvas, message, nextFps, {
          onProgress: (next) => setProgress(next),
          onError: (messageText) => {
            setError(messageText);
            setRunning(false);
            pushToast(messageText, "error");
          },
        });
        controllerRef.current = controller;
        setRunning(true);
      } catch (err) {
        const messageText = err instanceof Error ? err.message : String(err);
        setError(messageText);
        setRunning(false);
        pushToast(messageText, "error");
      }
    },
    [prepared, pushToast, stopController],
  );

  const prepareFile = useCallback(
    async (kind: "file" | "image", file: File) => {
      if (file.size > MAX_MESSAGE_BYTES) {
        pushToast("文件超过 4 MiB 上限，暂不支持传输", "error");
        return;
      }
      setPreparing(true);
      setError(null);
      setCompressNote(null);
      try {
        let bytes: Uint8Array;
        let name = file.name;
        let mime = file.type || "application/octet-stream";
        if (kind === "image" && autoCompress && file.size > COMPRESS_THRESHOLD_BYTES) {
          const result = await engine.compressImage(file);
          bytes = result.data;
          name = result.name || name;
          mime = result.mime || mime;
          if (result.compressed) {
            setCompressNote({ originalSize: result.originalSize, size: result.size });
          }
        } else {
          bytes = new Uint8Array(await file.arrayBuffer());
        }
        const message = await engine.prepareBytes(kind, bytes, { name, mime, transport: "light" });
        startWith(message, fps);
      } catch (err) {
        const messageText = err instanceof Error ? err.message : String(err);
        setError(messageText);
        pushToast(messageText, "error");
      } finally {
        setPreparing(false);
      }
    },
    [autoCompress, fps, pushToast, startWith],
  );

  const startText = async () => {
    if (!text.trim()) {
      pushToast("请先输入或粘贴文本", "info");
      return;
    }
    setPreparing(true);
    setError(null);
    setCompressNote(null);
    try {
      const message = await engine.prepareText(text, { transport: "light" });
      startWith(message, fps);
    } catch (err) {
      const messageText = err instanceof Error ? err.message : String(err);
      setError(messageText);
      pushToast(messageText, "error");
    } finally {
      setPreparing(false);
    }
  };

  const paste = async () => {
    try {
      const clipboardText = await navigator.clipboard?.readText?.();
      if (clipboardText) {
        setText(clipboardText);
        pushToast("已粘贴剪贴板文本", "success");
        return;
      }
    } catch {
      /* ignore */
    }
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((type) => type.startsWith("image/"));
          if (!imageType) continue;
          const blob = await item.getType(imageType);
          const extension = imageType.split("/")[1] ?? "png";
          await prepareFile("image", new File([blob], `clipboard.${extension}`, { type: imageType }));
          return;
        }
      }
    } catch {
      /* ignore */
    }
    pushToast("无法读取剪贴板，请手动粘贴", "error");
  };

  const changeFps = (next: number) => {
    setFps(next);
    if (running && prepared) startWith(prepared, next);
  };

  const stop = () => {
    stopController();
    // Keep "已停止" rather than falling back to "待开始" while the panel below
    // still tells the user it stopped and can be resumed.
    setStopped(true);
  };

  const clear = () => {
    stopController();
    if (prepared) engine.forget(prepared);
    setPrepared(null);
    setProgress(null);
    setStopped(false);
    setCompressNote(null);
    setError(null);
  };

  const oversized = prepared !== null && prepared.size > WARN_MESSAGE_BYTES;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <div className="glass flex flex-col items-center rounded-3xl p-4 md:p-6">
          <div className="mb-3 flex w-full items-center justify-between gap-2">
            <StatusPill tone={running ? "live" : stopped ? "ok" : "idle"}>
              {running ? "光码播放中" : stopped ? "已停止" : "待开始"}
            </StatusPill>
            <span className="chip">
              <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
              {fps} fps
            </span>
          </div>

          <div className="qr-card w-full max-w-[400px] md:max-w-[440px]">
            <canvas
              ref={canvasRef}
              width={640}
              height={640}
              data-testid="qr-canvas"
              aria-label="光码二维码画布"
              className="qr-canvas aspect-square"
            />
          </div>

          <p className="mt-3 text-center text-[11px] leading-relaxed text-muted">
            让接收端的摄像头对准屏幕。二维码会循环播放清单与数据帧。
          </p>

          <div className="mt-3 w-full rounded-xl border border-white/8 bg-[#050e1a]/60 px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] tabular text-muted">
              <span>
                {progress
                  ? `帧 ${progress.packetIndex + 1}/${progress.scheduledCount}`
                  : "帧 —/—"}
              </span>
              <span>
                {progress ? `数据块 ${progress.seq}/${progress.total || "—"}` : "数据块 —/—"}
              </span>
              <span>{progress ? `第 ${progress.cycle + 1} 轮` : "第 — 轮"}</span>
            </div>
            <ProgressBar
              className="mt-2"
              value={progress ? progress.packetIndex + 1 : 0}
              max={progress?.scheduledCount ?? 1}
              label="光码帧进度"
            />
          </div>

          <div
            data-testid="light-progress"
            aria-live="polite"
            className="mt-2 w-full rounded-xl border border-white/8 bg-[#050e1a]/40 px-3 py-2 text-[11px] leading-relaxed text-muted"
          >
            {running
              ? progress
                ? `正在发送第 ${progress.seq}/${progress.total || "—"} 个数据块 · 第 ${progress.cycle + 1} 轮 · ${progress.fps} fps`
                : "正在生成首帧光码…"
              : prepared
                ? `已停止。一轮约 ${formatDuration(duration)}，点击「开始光码」继续循环。`
                : "输入文本或选择文件后开始生成动画光码。"}
          </div>
        </div>

        <div className="glass rounded-3xl p-4 md:p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-ink">光码发送</h3>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
                每帧约 1.3 KB，屏幕越大、帧率越高，接收越稳定。
              </p>
            </div>
            <label className="flex items-center gap-2 text-[11px] text-muted">
              帧率
              <select
                data-testid="light-fps"
                aria-label="光码帧率"
                value={fps}
                onChange={(event) => changeFps(Number(event.target.value))}
                className="field h-8 w-20 px-2 text-xs"
              >
                {FPS_VALUES.map((value) => (
                  <option key={value} value={value}>
                    {value} fps
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label htmlFor="light-text" className="mt-4 block text-xs font-medium text-muted">
            文本内容
          </label>
          <textarea
            id="light-text"
            data-testid="light-textarea"
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={4}
            placeholder="输入要编码为光码的文本…"
            className="field scroll-slim mt-1.5 resize-y px-3.5 py-3 text-sm"
          />
          <div className="mt-1.5 flex justify-between text-[11px] text-muted">
            <span>同样支持文件与图片</span>
            <span className="tabular">{formatBytes(textBytes)}</span>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void paste()}
              className="btn-secondary px-3 py-2 text-xs"
            >
              <ClipboardPaste className="h-4 w-4" aria-hidden="true" />
              粘贴
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="btn-secondary px-3 py-2 text-xs"
            >
              <FilePlus2 className="h-4 w-4" aria-hidden="true" />
              文件
            </button>
            <input
              ref={fileInputRef}
              type="file"
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void prepareFile("file", file);
              }}
            />
            <button
              type="button"
              onClick={() => imageInputRef.current?.click()}
              className="btn-secondary px-3 py-2 text-xs"
            >
              <ImagePlus className="h-4 w-4" aria-hidden="true" />
              图片
            </button>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void prepareFile("image", file);
              }}
            />
          </div>

          <div className="mt-3 flex gap-2">
            <button
              type="button"
              data-testid="btn-light-start"
              onClick={() => {
                if (text.trim()) void startText();
                else if (prepared) startWith(prepared, fps);
              }}
              disabled={preparing || (!text.trim() && !prepared)}
              className="btn-primary h-12 flex-1 px-4 text-sm"
            >
              {preparing ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="h-4 w-4" aria-hidden="true" />
              )}
              {text.trim() ? "开始光码" : prepared ? "继续光码" : "开始光码"}
            </button>
            {running ? (
              <button
                type="button"
                data-testid="btn-light-stop"
                onClick={stop}
                className="btn-secondary h-12 px-4 text-sm"
              >
                <Square className="h-4 w-4" aria-hidden="true" />
                停止
              </button>
            ) : null}
          </div>

          {prepared ? (
            <div className="mt-3 flex items-start gap-2 rounded-xl border border-white/8 bg-white/2 px-3 py-2.5">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sonic/12 text-sonic">
                <KindIcon kind={prepared.kind} className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-ink">{prepared.name}</p>
                <p className="mt-0.5 text-[11px] text-muted">
                  {kindLabel(prepared.kind)} · {formatBytes(prepared.size)} · {prepared.scheduledCount} 帧 ·
                  一轮约 {formatDuration(duration)}
                </p>
                {compressNote ? (
                  <p className="mt-0.5 text-[11px] text-emerald-300/90">
                    已压缩 {formatBytes(compressNote.originalSize)} → {formatBytes(compressNote.size)}
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={clear}
                aria-label="清除光码内容"
                className="btn-ghost h-7 w-7 shrink-0 rounded-lg p-0"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {oversized ? (
            <p className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/8 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              内容较大（{formatBytes(prepared!.size)}），光码传完约需 {formatDuration(duration)}。建议提高到 8–12 fps。
            </p>
          ) : null}

          {error ? (
            <p className="mt-2.5 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-400/8 px-3 py-2 text-[11px] leading-relaxed text-rose-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {error}
            </p>
          ) : null}

          <p className="mt-3 text-[11px] leading-relaxed text-muted">
            提示：降低屏幕亮度、减少反光，保持二维码完整入镜。每帧带 CRC 校验，整条消息收完后还会核对 SHA-256。
          </p>
        </div>
      </div>
    </div>
  );
}
