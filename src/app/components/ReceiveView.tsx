import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowRightLeft,
  ChevronDown,
  ChevronUp,
  Ear,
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
  runUltrasonicHardwareCheck,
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
import { UltrasonicSpectrum } from "./UltrasonicSpectrum";
import { StatusPill, Switch } from "./ui";

const CALIBRATION_FREQS = [18_000, 18_500, 19_000, 19_500] as const;

export function ReceiveView() {
  const receiveMode = useAppStore((state) => state.receiveMode);
  const setReceiveMode = useAppStore((state) => state.setReceiveMode);
  const listening = useAppStore((state) => state.listening);
  const receiveStarting = useAppStore((state) => state.receiveStarting);
  const receiveError = useAppStore((state) => state.receiveError);
  const receiveHealth = useAppStore((state) => state.receiveHealth);
  const spectrum = useAppStore((state) => state.spectrum);
  const hwDiagnosis = useAppStore((state) => state.hwDiagnosis);
  const hwCheckRunning = useAppStore((state) => state.hwCheckRunning);
  const settings = useAppStore((state) => state.settings);
  const updateSetting = useAppStore((state) => state.updateSetting);
  const pushToast = useAppStore((state) => state.pushToast);

  // Silent floor calibration panel
  const [calibOpen, setCalibOpen] = useState(false);
  const [calibPlayingHz, setCalibPlayingHz] = useState<number | null>(null);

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
  const [zoomValue, setZoomValue] = useState(1);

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
        {
          signal: abort.signal,
          preferNative: settings.preferNativeBarcode,
        },
      );

      if (abort.signal.aborted) {
        await ctrl.stop().catch(() => undefined);
        return;
      }

      opticalCtrlRef.current = ctrl;
      setCamScanning(true);
      setCapabilities(ctrl.capabilities);
      setActiveDeviceId(ctrl.activeDeviceId);
      setZoomValue(ctrl.capabilities.zoom?.min ?? 1);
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
      setZoomValue(nextCaps.zoom?.min ?? 1);
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "切换摄像头失败", "error");
    }
  };

  const handleToggleTorch = async () => {
    const ctrl = opticalCtrlRef.current;
    if (!ctrl) return;
    const next = !torchOn;
    const ok = await ctrl.setTorch(next);
    if (ok) setTorchOn(next);
  };

  const handleZoomChange = async (nextZoom: number) => {
    const ctrl = opticalCtrlRef.current;
    if (!ctrl) return;
    setZoomValue(nextZoom);
    await ctrl.setZoom(nextZoom);
  };

  const playCalibTone = async (hz: number) => {
    if (calibPlayingHz !== null) return;
    engine.primeAudio();
    setCalibPlayingHz(hz);
    try {
      const res = await engine.playSilentCalibration(hz, 0.65);
      if (!res.ok && res.reason) {
        pushToast(res.reason, "error");
      }
    } finally {
      setCalibPlayingHz(null);
    }
  };

  const healthTone =
    receiveHealth.state === "receiving"
      ? "ok"
      : receiveHealth.state === "listening"
        ? "live"
        : receiveHealth.state === "error" ||
            receiveHealth.state === "no-audio" ||
            receiveHealth.state === "decode-failing"
          ? "warn"
          : "idle";

  return (
    <div className="flex flex-col gap-4">
      {/* Mode Pill: Acoustic Listen vs Optical Scan */}
      <div className="glass flex flex-wrap items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5">
        <div role="tablist" aria-label="接收通道" className="flex items-center gap-1.5">
          <button
            type="button"
            role="tab"
            aria-selected={receiveMode === "acoustic"}
            data-testid="receive-mode-acoustic"
            onClick={() => switchReceiveMode("acoustic")}
            className={clsx(
              "inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition",
              receiveMode === "acoustic"
                ? "bg-sonic/18 text-sonic-soft ring-1 ring-sonic/45"
                : "text-muted hover:bg-white/6 hover:text-ink",
            )}
          >
            <Radio className="h-3.5 w-3.5" aria-hidden="true" />
            无声监听
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={receiveMode === "optical"}
            data-testid="receive-mode-optical"
            onClick={() => switchReceiveMode("optical")}
            className={clsx(
              "inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition",
              receiveMode === "optical"
                ? "bg-beacon/20 text-beacon ring-1 ring-beacon/45"
                : "text-muted hover:bg-white/6 hover:text-ink",
            )}
          >
            <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
            光码扫码
          </button>
        </div>

        <label className="flex items-center gap-2 text-xs text-muted">
          <span>收到自动复制</span>
          <Switch
            checked={settings.autoCopy}
            onChange={(next) => updateSetting("autoCopy", next)}
            label="收到文本后自动复制"
          />
        </label>
      </div>

      {/* Active Receiver Panel */}
      {receiveMode === "acoustic" ? (
        <section className="glass flex flex-col gap-3.5 rounded-3xl p-4 md:p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Radio className="h-4 w-4 text-sonic" aria-hidden="true" />
                18.5–20 kHz 无声超声波监听
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                开启后可自动解码附近发出的无声超声波文本与短数据；切到其他页面仍可按需恢复。
              </p>
            </div>
            <StatusPill tone={healthTone}>{receiveHealthLabel(receiveHealth)}</StatusPill>
          </div>

          <UltrasonicSpectrum snapshot={spectrum} active={listening} />

          <div className="flex flex-wrap gap-2">
            {!listening ? (
              <button
                type="button"
                data-testid="btn-listen"
                onClick={() => void startAcousticReceiveService()}
                disabled={receiveStarting}
                className="btn-primary h-11 flex-1 px-4 text-sm"
              >
                {receiveStarting ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mic className="h-4 w-4" aria-hidden="true" />
                )}
                {receiveStarting ? "正在启动麦克风…" : "开启无声监听"}
              </button>
            ) : (
              <button
                type="button"
                data-testid="btn-stop"
                onClick={() => void stopAcousticReceiveService()}
                className="btn-secondary h-11 flex-1 border-rose-400/35 px-4 text-sm text-rose-200 hover:bg-rose-400/15"
              >
                <Square className="h-4 w-4" aria-hidden="true" />
                停止监听
              </button>
            )}

            <button
              type="button"
              data-testid="btn-hw-check"
              onClick={() => void runUltrasonicHardwareCheck()}
              disabled={hwCheckRunning}
              className="btn-secondary h-11 px-4 text-xs"
            >
              {hwCheckRunning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Activity className="h-3.5 w-3.5 text-sonic" aria-hidden="true" />
              )}
              {hwCheckRunning ? "2 秒频响检测中…" : "麦克风超声波自检"}
            </button>
          </div>

          {/* 2-Second Hardware Self-Check Diagnosis */}
          {hwDiagnosis ? (
            <div
              data-testid="hw-check-result"
              className={clsx(
                "flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-3.5 py-2.5 text-xs",
                hwDiagnosis.status === "ok"
                  ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-100"
                  : "border-amber-400/35 bg-amber-400/10 text-amber-100",
              )}
            >
              <p className="min-w-0 flex-1 leading-relaxed">{hwDiagnosis.summary}</p>
              {hwDiagnosis.suggestOptical ? (
                <button
                  type="button"
                  onClick={() => setReceiveMode("optical")}
                  className="btn-secondary shrink-0 px-3 py-1.5 text-xs"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  切换为光码
                </button>
              ) : null}
            </div>
          ) : null}

          {receiveError ? (
            <p className="rounded-xl border border-rose-400/30 bg-rose-400/10 px-3 py-2 text-xs text-rose-200">
              {receiveError}
            </p>
          ) : null}

          {/* Expandable Silent Floor Hearing Calibration */}
          <div className="rounded-2xl border border-white/8 bg-[#050e1a]/50 px-3.5 py-2.5">
            <button
              type="button"
              onClick={() => setCalibOpen((v) => !v)}
              className="flex w-full items-center justify-between text-xs font-medium text-muted hover:text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <Ear className="h-3.5 w-3.5 text-sonic" aria-hidden="true" />
                听觉静默底限校准（确认哪一频段对你完全不可闻）
              </span>
              {calibOpen ? (
                <ChevronUp className="h-4 w-4" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
            {calibOpen ? (
              <div className="mt-3 space-y-2">
                <p className="text-[11px] leading-relaxed text-muted">
                  点击试听 0.65 秒柔和无爆音高频脉冲。年轻人通常在 18.5–19.0 kHz 以上彻底听不见；默认发送使用 19.0 kHz。
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {CALIBRATION_FREQS.map((hz) => (
                    <button
                      key={hz}
                      type="button"
                      disabled={calibPlayingHz !== null}
                      onClick={() => void playCalibTone(hz)}
                      className="btn-secondary py-2 text-xs tabular"
                    >
                      {calibPlayingHz === hz ? "播放中…" : `${(hz / 1000).toFixed(1)} kHz`}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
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
          zoomValue={zoomValue}
          onStart={() => void startCameraScan()}
          onStop={() => void stopCameraScan()}
          onSwitchCamera={(id) => void handleSwitchCamera(id)}
          onToggleTorch={() => void handleToggleTorch()}
          onZoomChange={(z) => void handleZoomChange(z)}
        />
      )}

      {/* Unified Incoming Feed */}
      <section className="glass rounded-3xl p-4 md:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">收到的消息</h3>
          <span className="text-[11px] text-muted">端到端 SHA-256 核对 · 本地解包</span>
        </div>
        <IncomingList />
      </section>

      {/* Local Offline History */}
      <HistoryList />
    </div>
  );
}
