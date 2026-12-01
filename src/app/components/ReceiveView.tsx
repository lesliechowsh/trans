import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRightLeft,
  Loader2,
  Mic,
  QrCode,
  Radio,
  Square,
} from "lucide-react";
import clsx from "clsx";
import * as engine from "../engine";
import { receiveHealthLabel } from "../receive-health";
import {
  startAcousticReceiveService,
  stopAcousticReceiveService,
} from "../receive-service";
import { useAppStore } from "../store";
import type {
  OpticalCameraCapabilities,
  OpticalCameraDevice,
  OpticalReceiveController,
  OpticalRxProgress,
} from "../types";
import { handleCompletedEnvelope } from "../useIncoming";
import { HistoryList } from "./HistoryList";
import { IncomingList } from "./IncomingList";
import { OpticalViewfinder } from "./OpticalViewfinder";
import { ProgressBar, StatusPill } from "./ui";

export function ReceiveView() {
  const receiveMode = useAppStore((state) => state.receiveMode);
  const setReceiveMode = useAppStore((state) => state.setReceiveMode);
  const listening = useAppStore((state) => state.listening);
  const receiveStarting = useAppStore((state) => state.receiveStarting);
  const receiveError = useAppStore((state) => state.receiveError);
  const micHint = useAppStore((state) => state.micHint);
  const receiveHealth = useAppStore((state) => state.receiveHealth);
  const incoming = useAppStore((state) => state.incoming);
  const pushToast = useAppStore((state) => state.pushToast);

  // Optical camera receive state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const opticalCtrlRef = useRef<OpticalReceiveController | null>(null);
  const opticalAbortRef = useRef<AbortController | null>(null);

  const [camStarting, setCamStarting] = useState(false);
  const [camScanning, setCamScanning] = useState(false);
  const [camError, setCamError] = useState<string | null>(null);
  const [opticalTelemetry, setOpticalTelemetry] = useState<OpticalRxProgress | null>(null);
  const [cameras, setCameras] = useState<OpticalCameraDevice[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<OpticalCameraCapabilities | null>(null);
  const [torchOn, setTorchOn] = useState(false);

  const stopCameraScan = useCallback(async () => {
    opticalAbortRef.current?.abort();
    opticalAbortRef.current = null;
    const active = opticalCtrlRef.current;
    opticalCtrlRef.current = null;
    setCamScanning(false);
    setTorchOn(false);
    setOpticalTelemetry(null);
    if (active) await active.stop().catch(() => undefined);
  }, []);

  useEffect(() => {
    return () => {
      opticalAbortRef.current?.abort();
      opticalAbortRef.current = null;
      const active = opticalCtrlRef.current;
      opticalCtrlRef.current = null;
      if (active) void active.stop().catch(() => undefined);
    };
  }, []);

  const switchReceiveMode = (nextMode: "acoustic" | "optical") => {
    if (nextMode !== "optical" && camScanning) {
      void stopCameraScan();
    }
    setReceiveMode(nextMode);
  };

  const startCameraScan = async () => {
    if (camScanning || camStarting) return;
    const video = videoRef.current;
    if (!video) {
      setCamError("相机预览尚未就绪，请稍后重试。");
      return;
    }

    opticalAbortRef.current?.abort();
    const abort = new AbortController();
    opticalAbortRef.current = abort;
    setCamStarting(true);
    setCamError(null);
    setOpticalTelemetry(null);

    try {
      const ctrl = await engine.startOpticalReceive(
        video,
        {
          onTelemetry: (t) => setOpticalTelemetry(t),
          onEnvelope: (bytes, msgId) => {
            void handleCompletedEnvelope(bytes, "optical", msgId);
          },
          onError: (msg) => {
            setCamError(msg);
            pushToast(msg, "error");
            void stopCameraScan();
          },
        },
        { signal: abort.signal },
      );

      if (abort.signal.aborted) {
        await ctrl.stop().catch(() => undefined);
        return;
      }

      opticalCtrlRef.current = ctrl;
      setCamScanning(true);
      setCapabilities(ctrl.capabilities);
      setActiveDeviceId(ctrl.activeDeviceId);
      const list = await ctrl.listCameras();
      setCameras(list);
    } catch (err: unknown) {
      if (abort.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      setCamError(msg);
      pushToast(msg, "error");
    } finally {
      if (opticalAbortRef.current === abort) opticalAbortRef.current = null;
      setCamStarting(false);
    }
  };

  const handleSwitchCamera = async (deviceId: string) => {
    const ctrl = opticalCtrlRef.current;
    if (!ctrl || !deviceId) return;
    try {
      const nextCaps = await ctrl.switchCamera(deviceId);
      setCapabilities(nextCaps);
      setActiveDeviceId(deviceId);
      setTorchOn(false);
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "切换镜头失败", "error");
    }
  };

  const handleToggleTorch = async () => {
    const ctrl = opticalCtrlRef.current;
    if (!ctrl) return;
    const next = !torchOn;
    const ok = await ctrl.setTorch(next);
    if (ok) setTorchOn(next);
  };

  const activeAcousticIncoming = incoming.find(
    (item) => item.transport === "acoustic" && item.status === "receiving",
  );
  const acousticPct =
    activeAcousticIncoming && activeAcousticIncoming.total > 0
      ? Math.min(
          99,
          Math.round((activeAcousticIncoming.received / activeAcousticIncoming.total) * 100),
        )
      : 0;

  const healthTone =
    receiveHealth.state === "receiving"
      ? "ok"
      : receiveHealth.state === "listening" || receiveHealth.state === "signal-no-frame"
        ? "live"
        : receiveHealth.state === "error" || receiveHealth.state === "no-audio"
          ? "warn"
          : "idle";

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-4">
      {/* Clean 2-Button Toggle: Sound vs QR */}
      <div
        role="tablist"
        aria-label="接收方式"
        className="glass grid grid-cols-2 gap-1.5 rounded-2xl p-1.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={receiveMode === "acoustic"}
          data-testid="receive-mode-acoustic"
          onClick={() => switchReceiveMode("acoustic")}
          className={clsx(
            "flex items-center justify-center gap-2 rounded-xl py-2 text-xs font-semibold transition",
            receiveMode === "acoustic"
              ? "bg-sonic/18 text-sonic-soft ring-1 ring-sonic/45"
              : "text-muted hover:bg-white/6 hover:text-ink",
          )}
        >
          <Radio className="h-3.5 w-3.5" aria-hidden="true" />
          声音接收
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={receiveMode === "optical"}
          data-testid="receive-mode-optical"
          onClick={() => switchReceiveMode("optical")}
          className={clsx(
            "flex items-center justify-center gap-2 rounded-xl py-2 text-xs font-semibold transition",
            receiveMode === "optical"
              ? "bg-beacon/20 text-beacon ring-1 ring-beacon/45"
              : "text-muted hover:bg-white/6 hover:text-ink",
          )}
        >
          <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
          扫码接收
        </button>
      </div>

      {/* Active Receiver Card */}
      {receiveMode === "acoustic" ? (
        <section className="glass flex flex-col items-center gap-4 rounded-3xl p-5 text-center">
          <div className="flex w-full items-center justify-between">
            <h2 className="text-sm font-semibold text-ink">声音接收</h2>
            <StatusPill tone={healthTone}>{receiveHealthLabel(receiveHealth)}</StatusPill>
          </div>

          {/* Calm Living Pulse Circle */}
          <div className="flex flex-col items-center py-3">
            <div
              className={clsx(
                "relative flex h-24 w-24 items-center justify-center rounded-full border transition-all duration-300",
                listening
                  ? "border-sonic/50 bg-sonic/12 shadow-[0_0_48px_-10px_rgba(62,233,214,0.65)]"
                  : "border-white/12 bg-white/4",
              )}
            >
              {listening ? (
                <span
                  aria-hidden="true"
                  className="pulse-dot absolute inset-2 rounded-full border border-sonic/35"
                />
              ) : null}
              <Mic
                className={clsx("h-8 w-8", listening ? "text-sonic" : "text-muted")}
                aria-hidden="true"
              />
            </div>

            <p className="mt-3 text-sm font-medium text-ink">
              {listening ? "正在静音等待接收…" : "开启后靠近发送端即可自动接收"}
            </p>
            <p className="mt-1 text-xs text-muted">
              {listening
                ? "保持两台设备靠近，无需任何额外操作"
                : "适合快速接收文字、链接和验证码"}
            </p>
          </div>

          {/* Active Multi-Chunk Audio Progress */}
          {activeAcousticIncoming ? (
            <div className="w-full rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3.5 py-2.5 text-left">
              <div className="flex items-center justify-between text-xs tabular text-sonic-soft">
                <span>正在接收</span>
                <span>{acousticPct}%</span>
              </div>
              <ProgressBar
                className="mt-2"
                value={activeAcousticIncoming.received}
                max={Math.max(activeAcousticIncoming.total, 1)}
                label="声音接收进度"
              />
            </div>
          ) : null}

          <div className="flex w-full gap-2">
            {!listening ? (
              <button
                type="button"
                data-testid="btn-listen"
                onClick={() => {
                  engine.primeAudio();
                  void startAcousticReceiveService();
                }}
                disabled={receiveStarting}
                className="btn-primary h-12 flex-1 px-5 text-sm"
              >
                {receiveStarting ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mic className="h-4 w-4" aria-hidden="true" />
                )}
                {receiveStarting ? "正在开启…" : "开启声音接收"}
              </button>
            ) : (
              <button
                type="button"
                data-testid="btn-stop"
                onClick={() => void stopAcousticReceiveService()}
                className="btn-secondary h-12 flex-1 border-rose-400/35 px-5 text-sm text-rose-200 hover:bg-rose-400/15"
              >
                <Square className="h-4 w-4" aria-hidden="true" />
                停止
              </button>
            )}
          </div>

          {/* Silent Background Diagnosis Hint */}
          {micHint ? (
            <div
              data-testid="mic-hint"
              className="flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-400/35 bg-amber-400/10 px-3.5 py-2.5 text-left text-xs text-amber-100"
            >
              <p className="min-w-0 flex-1 leading-relaxed">{micHint}</p>
              <button
                type="button"
                onClick={() => switchReceiveMode("optical")}
                className="btn-secondary shrink-0 px-3 py-1.5 text-xs"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                切换扫码接收
              </button>
            </div>
          ) : null}

          {receiveError ? (
            <p className="w-full rounded-xl border border-rose-400/30 bg-rose-400/10 px-3 py-2 text-left text-xs leading-relaxed text-rose-200">
              {receiveError}
            </p>
          ) : null}
        </section>
      ) : (
        <OpticalViewfinder
          videoRef={videoRef}
          scanning={camScanning}
          starting={camStarting}
          error={camError}
          telemetry={opticalTelemetry}
          cameras={cameras}
          activeDeviceId={activeDeviceId}
          capabilities={capabilities}
          torchOn={torchOn}
          onStart={() => void startCameraScan()}
          onStop={() => void stopCameraScan()}
          onSwitchCamera={(id) => void handleSwitchCamera(id)}
          onToggleTorch={() => void handleToggleTorch()}
        />
      )}

      {/* Unified Incoming Feed */}
      <section className="glass rounded-3xl p-4 md:p-5">
        <h3 className="mb-3 text-sm font-semibold text-ink">收到的内容</h3>
        <IncomingList />
      </section>

      {/* Local Offline History */}
      <HistoryList />
    </div>
  );
}
