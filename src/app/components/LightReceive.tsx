import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CameraOff,
  Loader2,
  QrCode,
  ScanLine,
  Square,
} from "lucide-react";
import * as engine from "../engine";
import { useAppStore } from "../store";
import type { LightScanInfo, ReceiveController } from "../types";
import { useIncomingFlow } from "../useIncoming";
import { IncomingList } from "./IncomingList";
import { ProgressBar, StatusPill } from "./ui";

export function LightReceive() {
  const pushToast = useAppStore((state) => state.pushToast);
  const resetIncoming = useAppStore((state) => state.resetIncoming);
  const incoming = useAppStore((state) => state.incoming);
  const setReceiveStats = useAppStore((state) => state.setReceiveStats);

  const { handleManifest, handleProgress, handleComplete } = useIncomingFlow();

  const [starting, setStarting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastScan, setLastScan] = useState<LightScanInfo | null>(null);
  const [scanCount, setScanCount] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const controllerRef = useRef<ReceiveController | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const stop = useCallback(async () => {
    abortRef.current?.abort();
    abortRef.current = null;
    const controller = controllerRef.current;
    controllerRef.current = null;
    setScanning(false);
    if (controller) await controller.stop().catch(() => undefined);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      const controller = controllerRef.current;
      controllerRef.current = null;
      if (controller) void controller.stop().catch(() => undefined);
    };
  }, []);

  const start = async () => {
    if (scanning || starting) return;
    const video = videoRef.current;
    if (!video) {
      setError("相机预览尚未就绪，请稍后重试。");
      return;
    }
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setStarting(true);
    setError(null);
    setLastScan(null);
    setScanCount(0);
    resetIncoming();
    setReceiveStats({ framesSeen: 0, framesDecoded: 0, framesFailed: 0 });
    try {
      const controller = await engine.startLightReceive(
        video,
        {
          onScan: (info) => {
            setLastScan(info);
            setScanCount((count) => count + 1);
          },
          onManifest: handleManifest,
          onProgress: handleProgress,
          onComplete: (message) => {
            void handleComplete(message);
          },
          onError: (message) => {
            setError(message);
            pushToast(message, "error");
            setScanning(false);
            const active = controllerRef.current;
            controllerRef.current = null;
            if (active) void active.stop().catch(() => undefined);
          },
        },
        { signal: abort.signal },
      );
      if (abort.signal.aborted) {
        await controller.stop().catch(() => undefined);
        return;
      }
      controllerRef.current = controller;
      setScanning(true);
    } catch (err) {
      if (abort.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      pushToast(message, "error");
      setScanning(false);
    } finally {
      if (abortRef.current === abort) abortRef.current = null;
      setStarting(false);
    }
  };

  const active = incoming.find((item) => item.status === "receiving");
  const decodedProgress = incoming.reduce(
    (acc, item) => ({
      received: acc.received + item.received,
      total: acc.total + Math.max(item.total, 1),
    }),
    { received: 0, total: 0 },
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="glass rounded-3xl p-4 md:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
              <QrCode className="h-4 w-4 text-sonic" aria-hidden="true" />
              光码接收
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              将摄像头对准发送端的动画二维码。重复帧会被自动忽略。
            </p>
          </div>
          <StatusPill tone={scanning ? "live" : "idle"}>
            {scanning ? "相机扫描中" : "相机未启动"}
          </StatusPill>
        </div>

        <div className="mt-3 overflow-hidden rounded-2xl border border-white/10 bg-black/50">
          <div className="relative aspect-[4/3] w-full">
            <video
              ref={videoRef}
              data-testid="camera-video"
              aria-label="光码相机预览"
              playsInline
              muted
              autoPlay
              className="h-full w-full object-cover"
            />
            {!scanning ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#050e1a]/70 text-center">
                <CameraOff className="h-7 w-7 text-muted" aria-hidden="true" />
                <p className="text-xs text-muted">相机未启动</p>
                <p className="max-w-[16rem] text-[11px] leading-relaxed text-muted/70">
                  点击下方按钮并允许摄像头权限；需要 HTTPS 或 localhost。
                </p>
              </div>
            ) : (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-8 rounded-xl border-2 border-sonic/40"
              >
                <span className="absolute -top-[2px] left-1/2 h-[2px] w-16 -translate-x-1/2 bg-sonic shadow-[0_0_16px_rgba(62,233,214,0.8)]" />
              </div>
            )}
          </div>
        </div>

        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <button
            type="button"
            data-testid="btn-light-listen"
            onClick={() => void start()}
            disabled={scanning || starting}
            className="btn-primary h-12 flex-1 px-4 text-sm"
          >
            {starting ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Camera className="h-4 w-4" aria-hidden="true" />
            )}
            {starting ? "正在启动相机…" : scanning ? "正在扫描…" : "启动相机扫描"}
          </button>
          {scanning ? (
            <button
              type="button"
              data-testid="btn-light-stop"
              onClick={() => void stop()}
              className="btn-secondary h-12 px-4 text-sm"
            >
              <Square className="h-4 w-4" aria-hidden="true" />
              停止
            </button>
          ) : null}
        </div>

        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <div
            data-testid="light-last-scan"
            aria-live="polite"
            className="rounded-xl border border-white/8 bg-[#050e1a]/60 px-3 py-2.5 text-[11px] leading-relaxed text-muted"
          >
            <span className="flex items-center gap-1.5 font-medium text-ink/85">
              <ScanLine className="h-3.5 w-3.5 text-beacon" aria-hidden="true" />
              最后扫描
            </span>
            <span className="mt-1 block tabular">
              {lastScan
                ? `消息 #${lastScan.msgId} · 第 ${lastScan.seq}/${lastScan.total || "—"} 包${
                    lastScan.duplicate ? "（重复，已忽略）" : ""
                  } · 累计 ${scanCount} 次`
                : scanning
                  ? "等待二维码进入画面…"
                  : "尚未扫描"}
            </span>
          </div>

          <div
            data-testid="light-progress"
            aria-live="polite"
            className="rounded-xl border border-white/8 bg-[#050e1a]/60 px-3 py-2.5 text-[11px] leading-relaxed text-muted"
          >
            <span className="font-medium text-ink/85">接收进度</span>
            <span className="mt-1 block tabular">
              {active
                ? `${active.name}：${active.received}/${Math.max(active.total, 1)} 包`
                : incoming.length > 0
                  ? `已收到 ${incoming.length} 条消息`
                  : scanning
                    ? "已启动，等待消息清单…"
                    : "未在接收"}
            </span>
            <ProgressBar
              className="mt-2"
              value={decodedProgress.received}
              max={Math.max(decodedProgress.total, 1)}
              label="光码接收进度"
              tone="beacon"
            />
          </div>
        </div>

        {error ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-400/8 px-3 py-2.5 text-xs leading-relaxed text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div>
              <p>{error}</p>
              <p className="mt-1 text-rose-200/70">
                请确认已允许摄像头权限，页面通过 HTTPS 或 localhost 打开，且没有其他应用占用相机。
              </p>
            </div>
          </div>
        ) : null}

        <p className="mt-3 text-[11px] leading-relaxed text-muted">
          光码接收约 10 fps；若长时间无进展，可调高发送端帧率或靠近屏幕。
        </p>
      </div>

      <div className="glass rounded-3xl p-4 md:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">收到的消息</h3>
          {incoming.length > 0 ? (
            <span className="text-[11px] text-muted">内容已核对 · 请自行确认来源</span>
          ) : null}
        </div>
        <IncomingList emptyHint="扫描到完整消息后，会在这里显示文本、图片或下载链接。" />
      </div>
    </div>
  );
}
