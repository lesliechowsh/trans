import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ClipboardPaste,
  FilePlus2,
  ImagePlus,
  Loader2,
  Pause,
  Play,
  Radio,
  Send,
  Square,
  Volume2,
  X,
} from "lucide-react";
import clsx from "clsx";
import * as engine from "../engine";
import {
  pauseSoundReceiveForPlayback,
  resumeSoundReceiveAfterPlayback,
} from "../receive-service";
import { useAppStore } from "../store";
import type {
  AudibleCheck,
  PreparedMessage,
  SendProgress,
  SoundSendController,
} from "../types";
import {
  COMPRESS_THRESHOLD_BYTES,
  MAX_MESSAGE_BYTES,
  WARN_MESSAGE_BYTES,
  formatBytes,
  formatClock,
  formatDuration,
  kindLabel,
} from "../util";
import { KindIcon, ProgressBar, StatusPill } from "./ui";
import { Waveform } from "./Waveform";

interface CompressNote {
  originalSize: number;
  size: number;
}

function audibleToneText(check: AudibleCheck): string {
  switch (check.tone) {
    case "playing":
      return "正在播放提示音…";
    case "completed":
      return "提示音已播放。你听到了吗？";
    case "blocked":
      return check.reason ?? "浏览器拦截了播放，请点击「重新播放提示音」。";
    case "unsupported":
      return check.reason ?? "当前浏览器不支持声音播放。";
    case "error":
      return check.reason ?? "提示音播放失败。";
    case "idle":
      return check.status === "failed"
        ? "没有确认到声音。请检查音量、静音开关和输出设备后重试。"
        : "准备播放提示音…";
  }
}

export function SendPanel() {
  const pushToast = useAppStore((state) => state.pushToast);
  const autoCompress = useAppStore((state) => state.settings.autoCompress);
  const soundBand = useAppStore((state) => state.settings.soundBand);
  const audibleCheck = useAppStore((state) => state.audibleCheck);
  const setAudibleCheck = useAppStore((state) => state.setAudibleCheck);
  const resetAudibleCheck = useAppStore((state) => state.resetAudibleCheck);

  const [text, setText] = useState("");
  const [pending, setPending] = useState<PreparedMessage | null>(null);
  const [preflight, setPreflight] = useState<PreparedMessage | null>(null);
  const [compressNote, setCompressNote] = useState<CompressNote | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState<SendProgress | null>(null);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const controllerRef = useRef<SoundSendController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  // Mirrors `pending` for the unmount cleanup, which must not re-run when the
  // pending message changes.
  const pendingRef = useRef<PreparedMessage | null>(null);
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);

  const textBytes = useMemo(() => new TextEncoder().encode(text).byteLength, [text]);
  const duration = pending ? engine.estimateSoundDuration(pending.scheduledCount) : 0;

  const stopController = useCallback(() => {
    try {
      controllerRef.current?.stop();
    } catch {
      /* ignore */
    }
    controllerRef.current = null;
    setPlaying(false);
    setPaused(false);
  }, []);

  useEffect(() => {
    return () => {
      try {
        controllerRef.current?.stop();
      } catch {
        /* ignore */
      }
      controllerRef.current = null;
      // Switching tabs unmounts this panel; without forgetting the prepared
      // message the engine registry keeps a full copy of the payload (up to
      // tens of MB after a few large files) alive until a page reload.
      if (pendingRef.current) engine.forget(pendingRef.current);
      resumeSoundReceiveAfterPlayback();
    };
  }, []);

  const runAudibleCheck = useCallback(async () => {
    setAudibleCheck({ tone: "playing", reason: null });
    const outcome = await engine.playAudibleCheck();
    if (outcome.result === "completed") {
      setAudibleCheck({ tone: "completed", reason: null });
    } else {
      setAudibleCheck({ tone: outcome.result, reason: outcome.reason ?? null });
    }
  }, [setAudibleCheck]);

  const startPlayback = useCallback(
    (prepared: PreparedMessage, options: { force?: boolean } = {}) => {
      const check = useAppStore.getState().audibleCheck;
      const confirmed = check.status === "passed" || check.status === "overridden";
      if (!options.force && !confirmed) {
        // Do not claim to be sending until the sender has confirmed its output
        // is audible. The tone is only a prompt; the user's answer is the gate.
        stopController();
        resumeSoundReceiveAfterPlayback();
        setPreflight(prepared);
        setError(null);
        void runAudibleCheck();
        return;
      }
      setPreflight(null);
      stopController();
      // Full duplex on one device would decode our own speaker. Pause the
      // always-on receiver while this tab is transmitting; resume on stop.
      pauseSoundReceiveForPlayback();
      if (pending && pending.id !== prepared.id) engine.forget(pending);
      setPending(prepared);
      setError(null);
      setProgress(null);
      setStopped(false);
      let failedSynchronously = false;
      try {
        const controller = engine.startSoundSend(
          prepared,
          {
            onProgress: (next) => setProgress(next),
            onError: (message) => {
              failedSynchronously = true;
              setError(message);
              setPlaying(false);
              setPaused(false);
              resumeSoundReceiveAfterPlayback();
              pushToast(message, "error");
            },
          },
          { band: soundBand },
        );
        controllerRef.current = controller;
        if (failedSynchronously) {
          // `startSoundSend` can report an error synchronously (no WebAudio,
          // blocked context). Never overwrite that with a green "playing".
          controller.stop();
          controllerRef.current = null;
          return;
        }
        setPlaying(true);
        setPaused(false);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        setPlaying(false);
        pushToast(message, "error");
      }
    },
    [pending, pushToast, runAudibleCheck, soundBand, stopController],
  );

  useEffect(() => {
    const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!mediaDevices?.addEventListener) return;
    const invalidate = () => {
      // Output route may have changed (headphones plugged in, Bluetooth gone).
      if (!useAppStore.getState().listening) useAppStore.getState().resetAudibleCheck();
    };
    mediaDevices.addEventListener("devicechange", invalidate);
    return () => mediaDevices.removeEventListener("devicechange", invalidate);
  }, []);

  const prepareAndPlayFile = useCallback(
    async (kind: "file" | "image", file: File) => {
      engine.primeAudio();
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
            pushToast(
              `图片已压缩 ${formatBytes(result.originalSize)} → ${formatBytes(result.size)}`,
              "success",
            );
          }
        } else {
          bytes = new Uint8Array(await file.arrayBuffer());
        }

        const prepared = await engine.prepareBytes(kind, bytes, { name, mime, transport: "sound" });
        startPlayback(prepared);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        pushToast(message, "error");
      } finally {
        setPreparing(false);
      }
    },
    [autoCompress, pushToast, startPlayback],
  );

  const handleFileRef = useRef(prepareAndPlayFile);
  useEffect(() => {
    handleFileRef.current = prepareAndPlayFile;
  }, [prepareAndPlayFile]);

  // Document-level paste: images become attachments, loose text fills the box.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editable =
        Boolean(target) &&
        (target!.tagName === "TEXTAREA" ||
          target!.tagName === "INPUT" ||
          target!.isContentEditable);

      // Only hijack a paste when it is not going into a field the user is
      // typing in. Grabbing an image out of an unrelated input (a settings
      // field, a search box) would silently start a transfer and mute the
      // receiver, which reads as the app acting on its own.
      if (editable) return;

      const files = Array.from(event.clipboardData?.files ?? []);
      const image = files.find((file) => file.type.startsWith("image/"));
      if (image) {
        event.preventDefault();
        void handleFileRef.current("image", image);
        return;
      }

      const pasted = event.clipboardData?.getData("text/plain");
      if (pasted) {
        event.preventDefault();
        setText(pasted);
        setPending(null);
        pushToast("已粘贴剪贴板文本", "success");
      }
    };

    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [pushToast]);

  const pasteFromClipboard = async () => {
    // Unlock audio while still inside the click gesture; image reads await.
    engine.primeAudio();
    try {
      const clipboardText = await navigator.clipboard?.readText?.();
      if (clipboardText) {
        setText(clipboardText);
        pushToast("已粘贴剪贴板文本", "success");
        return;
      }
    } catch {
      /* fall through to image / manual paste */
    }

    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imageType = item.types.find((type) => type.startsWith("image/"));
          if (!imageType) continue;
          const blob = await item.getType(imageType);
          const extension = imageType.split("/")[1] ?? "png";
          const file = new File([blob], `clipboard.${extension}`, { type: imageType });
          await prepareAndPlayFile("image", file);
          return;
        }
      }
    } catch {
      /* permission denied or unsupported */
    }

    pushToast("无法读取剪贴板，请检查权限，或使用 Ctrl/⌘ + V 手动粘贴", "error");
  };

  const sendText = async () => {
    engine.primeAudio();
    if (!text.trim()) {
      pushToast("请先输入或粘贴要发送的文本", "info");
      return;
    }
    setPreparing(true);
    setError(null);
    setCompressNote(null);
    try {
      const prepared = await engine.prepareText(text, { transport: "sound" });
      startPlayback(prepared);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      pushToast(message, "error");
    } finally {
      setPreparing(false);
    }
  };

  const togglePause = () => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (controller.paused) {
      controller.resume();
      setPaused(false);
    } else {
      controller.pause();
      setPaused(true);
    }
  };

  const stop = () => {
    stopController();
    resumeSoundReceiveAfterPlayback();
    // Keep the last frame progress so the pill can say "已停止" instead of
    // regressing to "待开始" while the card below already says it stopped.
    setStopped(true);
  };

  const clearPending = () => {
    stopController();
    resumeSoundReceiveAfterPlayback();
    if (pending) engine.forget(pending);
    setPending(null);
    setCompressNote(null);
    setProgress(null);
    setStopped(false);
    setError(null);
  };

  const oversized = pending !== null && pending.size > WARN_MESSAGE_BYTES;

  return (
    <section className="flex flex-col gap-4" aria-labelledby="send-heading">
      <div className="glass rounded-3xl p-4 md:p-6">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="send-heading" className="flex items-center gap-2 text-lg font-semibold text-ink">
              <Radio className="h-5 w-5 text-sonic" aria-hidden="true" />
              发送
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              把文本、文件或图片变成声音播放；接收端打开「接收」并开始聆听。
            </p>
          </div>
          <span className="chip shrink-0">
            <span className="h-1.5 w-1.5 rounded-full bg-sonic" aria-hidden="true" />
            声音 · 净速率约 1.2 kbps
          </span>
        </div>

        <label htmlFor="send-text" className="mb-1.5 block text-xs font-medium text-muted">
          文本内容
        </label>
        <textarea
          id="send-text"
          data-testid="send-textarea"
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={5}
          placeholder="在此输入或粘贴文本，例如网址、验证码、一段话…"
          className="field scroll-slim resize-y px-3.5 py-3 text-sm leading-relaxed"
        />
        <div className="mt-1.5 flex items-center justify-between text-[11px] text-muted">
          <span>支持 UTF-8，≤ 1000 字节内联于清单，更大文本自动分块</span>
          <span className="tabular">{formatBytes(textBytes)}</span>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          <button
            type="button"
            data-testid="btn-paste-clipboard"
            onClick={() => void pasteFromClipboard()}
            className="btn-secondary px-3 py-2.5 text-xs sm:text-sm"
          >
            <ClipboardPaste className="h-4 w-4" aria-hidden="true" />
            粘贴剪贴板
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="btn-secondary px-3 py-2.5 text-xs sm:text-sm"
          >
            <FilePlus2 className="h-4 w-4" aria-hidden="true" />
            选择文件
          </button>
          <input
            ref={fileInputRef}
            type="file"
            data-testid="input-file"
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void prepareAndPlayFile("file", file);
            }}
          />

          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            className="btn-secondary px-3 py-2.5 text-xs sm:text-sm"
          >
            <ImagePlus className="h-4 w-4" aria-hidden="true" />
            选择图片
          </button>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            data-testid="input-image"
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void prepareAndPlayFile("image", file);
            }}
          />

          <button
            type="button"
            data-testid="btn-send-text"
            onClick={() => void sendText()}
            disabled={preparing || !text.trim()}
            className="btn-primary col-span-2 px-4 py-2.5 text-sm sm:col-span-1 sm:ml-auto"
          >
            {preparing ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-4 w-4" aria-hidden="true" />
            )}
            发送文本
          </button>
        </div>
      </div>

      {preflight ? (
        <div data-testid="audible-check" className="glass rounded-3xl p-4 md:p-5">
          <div className="flex items-start gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-beacon/12 text-beacon">
              <Volume2 className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-ink">先确认发送端能出声</h3>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                即将发送「{preflight.name}」。会播放约 0.7 秒提示音（1 kHz）。
                数据本身在 16–19 kHz（或设置里的 12–15 kHz 兼容频段），听不到数据声是正常的；但提示音必须能听到。
              </p>
            </div>
          </div>

          <p
            data-testid="audible-check-state"
            aria-live="polite"
            className={clsx(
              "mt-3 rounded-xl border px-3 py-2 text-xs leading-relaxed",
              audibleCheck.tone === "blocked" ||
                audibleCheck.tone === "unsupported" ||
                audibleCheck.tone === "error" ||
                audibleCheck.status === "failed"
                ? "border-amber-400/25 bg-amber-400/8 text-amber-200"
                : "border-white/8 bg-[#050e1a]/60 text-muted",
            )}
          >
            {audibleToneText(audibleCheck)}
          </p>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="btn-audible-heard"
              disabled={audibleCheck.tone === "playing"}
              onClick={() => {
                const target = preflight;
                setAudibleCheck({ status: "passed" });
                setPreflight(null);
                if (target) startPlayback(target, { force: true });
              }}
              className="btn-primary px-4 py-2.5 text-xs"
            >
              听到了，开始发送
            </button>
            <button
              type="button"
              data-testid="btn-audible-not-heard"
              onClick={() => setAudibleCheck({ status: "failed", tone: "idle", reason: null })}
              className="btn-secondary px-4 py-2.5 text-xs"
            >
              没听到
            </button>
            <button
              type="button"
              data-testid="btn-audible-retry"
              disabled={audibleCheck.tone === "playing"}
              onClick={() => void runAudibleCheck()}
              className="btn-secondary px-4 py-2.5 text-xs"
            >
              重新播放提示音
            </button>
            {audibleCheck.status === "failed" ||
            audibleCheck.tone === "blocked" ||
            audibleCheck.tone === "unsupported" ||
            audibleCheck.tone === "error" ? (
              <button
                type="button"
                data-testid="btn-audible-override"
                onClick={() => {
                  const target = preflight;
                  setAudibleCheck({ status: "overridden" });
                  setPreflight(null);
                  if (target) startPlayback(target, { force: true });
                }}
                className="btn-ghost px-4 py-2.5 text-xs text-muted"
              >
                仍然发送
              </button>
            ) : null}
          </div>

          <ul
            data-testid="audible-guidance"
            className="mt-3 space-y-1 text-[11px] leading-relaxed text-muted"
          >
            <li>把媒体音量调到 50% 以上（不是铃声音量），并关闭系统静音。</li>
            <li>iPhone 请关闭侧边静音开关；应用会把网页音频切到「播放」模式。</li>
            <li>断开或调高蓝牙耳机/音箱；戴耳机时提示音走耳机，不代表对方能听到。</li>
            <li>保持页面在前台；蓝牙输出可能有 0.2–1 秒延迟。</li>
          </ul>
          <p className="mt-2 text-[11px] leading-relaxed text-muted/80">
            提示音只能证明这台设备的输出没有被静音，不能证明接收端能听到数据频段；
            若对方一直“在听但收不到”，请在设置中改用 12–15 kHz 兼容模式。最终以接收端状态为准。
          </p>
        </div>
      ) : null}

      {pending ? (
        <div className="glass rounded-3xl p-4 md:p-5">
          <div className="flex items-start gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-sonic/12 text-sonic">
              <KindIcon kind={pending.kind} className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-ink">{pending.name}</p>
              <p className="mt-0.5 text-[11px] text-muted">
                {kindLabel(pending.kind)} · {formatBytes(pending.size)} · {pending.packetCount} 个数据包
                {pending.scheduledCount !== pending.packetCount
                  ? `（每轮 ${pending.scheduledCount} 帧）`
                  : ""}
              </p>
              {compressNote ? (
                <p className="mt-1 text-[11px] text-emerald-300/90">
                  已压缩：{formatBytes(compressNote.originalSize)} → {formatBytes(compressNote.size)}
                </p>
              ) : null}
              <p className="mt-1 text-[11px] text-beacon">
                预计一轮 {formatDuration(duration)} · 循环播放直到停止
              </p>
            </div>
            <button
              type="button"
              onClick={clearPending}
              aria-label="清除待发送内容"
              className="btn-ghost h-8 w-8 shrink-0 rounded-lg p-0"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {oversized ? (
            <p className="mt-3 flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/8 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              内容较大（{formatBytes(pending.size)}）。声音传输较慢且可能受环境噪音影响，建议改用「光码」或缩短内容。
            </p>
          ) : null}

          <div className="mt-4 flex items-center gap-2">
            {!playing && !paused ? (
              <button
                type="button"
                data-testid="btn-restart"
                onClick={() => {
                  if (pending) startPlayback(pending);
                }}
                className="btn-primary h-14 flex-1 px-5 text-base"
              >
                <Play className="h-5 w-5" aria-hidden="true" />
                继续发送
              </button>
            ) : (
              <button
                type="button"
                onClick={togglePause}
                disabled={!playing}
                className="btn-primary h-14 flex-1 px-5 text-base"
              >
                {paused ? (
                  <Play className="h-5 w-5" aria-hidden="true" />
                ) : (
                  <Pause className="h-5 w-5" aria-hidden="true" />
                )}
                {paused ? "继续播放" : "暂停"}
              </button>
            )}
            <button
              type="button"
              data-testid="btn-stop"
              onClick={stop}
              disabled={!playing && !paused}
              className="btn-secondary h-14 px-5 text-base"
            >
              <Square className="h-5 w-5" aria-hidden="true" />
              停止
            </button>
          </div>
        </div>
      ) : null}

      <div className="glass rounded-3xl p-4 md:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">发送状态</h3>
          <div data-testid="send-status">
            <StatusPill tone={playing ? (paused ? "warn" : "live") : stopped ? "ok" : "idle"}>
              {playing ? (paused ? "已暂停" : "播放中") : stopped ? "已停止" : "待开始"}
            </StatusPill>
          </div>
        </div>

        {audibleCheck.status === "passed" || audibleCheck.status === "overridden" ? (
          <p
            data-testid="audible-warning"
            className={clsx(
              "mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-relaxed",
              audibleCheck.status === "overridden" ? "text-amber-200/90" : "text-emerald-300/80",
            )}
          >
            <span>
              {audibleCheck.status === "overridden"
                ? "未确认发送端有声，接收端可能收不到；请以接收端状态为准。"
                : "发送端已确认有声。"}
            </span>
            <button
              type="button"
              data-testid="btn-audible-recheck"
              onClick={() => {
                resetAudibleCheck();
                void runAudibleCheck();
              }}
              className="underline decoration-dotted underline-offset-2 hover:text-ink"
            >
              重新检测
            </button>
          </p>
        ) : null}

        <Waveform active={playing && !paused} className="mt-2" />

        <div
          data-testid="send-progress"
          aria-live="polite"
          className="mt-2 rounded-xl border border-white/8 bg-[#050e1a]/60 px-3 py-2.5"
        >
          {progress ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
                <span className="tabular text-ink/90">
                  包 {progress.packetIndex + 1}/{progress.scheduledCount}
                </span>
                <span className="tabular text-muted">
                  第 {progress.cycle + 1} 轮 · 数据块 {progress.seq}/{progress.total || "—"}
                </span>
                <span className="tabular text-muted">
                  {formatClock(progress.elapsedSec)} / 一轮 {formatClock(progress.durationSec)}
                </span>
              </div>
              <ProgressBar
                className="mt-2"
                value={progress.packetIndex + 1}
                max={progress.scheduledCount}
                label="发送帧进度"
              />
            </>
          ) : (
            <p className="text-xs leading-relaxed text-muted">
              {playing
                ? "正在启动声音播放…"
                : pending
                  ? "已停止。点击「继续发送」重新播放。"
                  : "准备就绪：继续输入文本或选择文件后开始发送。"}
            </p>
          )}
        </div>

        {error ? (
          <p className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-400/8 px-3 py-2 text-xs leading-relaxed text-rose-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        ) : null}

        <p className={clsx("mt-3 text-[11px] leading-relaxed text-muted")}>
          提示：接收端需在安静环境中、设备音量适中。发送进度只代表本机已调度播放，不代表对方已收到；请以接收端状态为准。声音传输无需网络，最多 4 MiB。
        </p>
      </div>
    </section>
  );
}
