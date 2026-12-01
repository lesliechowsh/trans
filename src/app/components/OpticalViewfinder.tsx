import { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  CameraOff,
  Flashlight,
  FlashlightOff,
  Loader2,
  ScanLine,
  Square,
  Sun,
  SwitchCamera,
  ZoomIn,
} from "lucide-react";
import clsx from "clsx";
import type {
  OpticalCameraCapabilities,
  OpticalCameraDevice,
  OpticalRxProgress,
  QuadPosition,
} from "../types";
import { formatBytes, formatDuration } from "../util";
import { ProgressBar, StatusPill } from "./ui";

const DROPLET_SLOTS = 24;

function mapQuadToViewBox(
  position: QuadPosition,
  videoWidth: number,
  videoHeight: number,
  boxWidth: number,
  boxHeight: number,
): string | null {
  if (videoWidth <= 0 || videoHeight <= 0 || boxWidth <= 0 || boxHeight <= 0) return null;
  const scale = Math.max(boxWidth / videoWidth, boxHeight / videoHeight);
  const renderedW = videoWidth * scale;
  const renderedH = videoHeight * scale;
  const offsetX = (boxWidth - renderedW) / 2;
  const offsetY = (boxHeight - renderedH) / 2;

  const project = (pt: { x: number; y: number }) =>
    `${(pt.x * scale + offsetX).toFixed(1)},${(pt.y * scale + offsetY).toFixed(1)}`;

  return [
    project(position.topLeft),
    project(position.topRight),
    project(position.bottomRight),
    project(position.bottomLeft),
  ].join(" ");
}

export function OpticalViewfinder({
  videoRef,
  scanning,
  starting,
  error,
  telemetry,
  cameras,
  activeDeviceId,
  capabilities,
  torchOn,
  zoomValue,
  onStart,
  onStop,
  onSwitchCamera,
  onToggleTorch,
  onZoomChange,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  scanning: boolean;
  starting: boolean;
  error: string | null;
  telemetry: OpticalRxProgress | null;
  cameras: readonly OpticalCameraDevice[];
  activeDeviceId: string | null;
  capabilities: OpticalCameraCapabilities | null;
  torchOn: boolean;
  zoomValue: number;
  onStart: () => void;
  onStop: () => void;
  onSwitchCamera: (deviceId: string) => void;
  onToggleTorch: () => void;
  onZoomChange: (zoom: number) => void;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => setBoxSize({ width: el.clientWidth, height: el.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const quadPoints = useMemo(() => {
    if (!scanning || !telemetry?.position) return null;
    return mapQuadToViewBox(
      telemetry.position,
      telemetry.videoWidth,
      telemetry.videoHeight,
      boxSize.width,
      boxSize.height,
    );
  }, [scanning, telemetry, boxSize]);

  const received = telemetry?.received ?? 0;
  const required = telemetry?.required ?? 0;
  const filledSlots =
    required > 0 ? Math.min(DROPLET_SLOTS, Math.round((received / required) * DROPLET_SLOTS)) : 0;

  return (
    <div className="glass rounded-3xl p-4 md:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <ScanLine className="h-4 w-4 text-beacon" aria-hidden="true" />
            高速光码扫码接收
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            将镜头对准发送端屏幕；自动支持静态单帧与喷泉动画码，乱序丢帧无感重组。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {scanning ? (
            <span className="chip text-[10px]">
              <Sun className="h-3 w-3 text-sonic" aria-hidden="true" />
              屏幕常亮
            </span>
          ) : null}
          <StatusPill tone={scanning ? "live" : "idle"}>
            {scanning
              ? telemetry?.engine === "native"
                ? "原生加速扫描"
                : "ZXing WASM 扫描"
              : "相机未启动"}
          </StatusPill>
        </div>
      </div>

      {/* Pro Viewfinder with Live AR Corner Quad */}
      <div className="mt-3 overflow-hidden rounded-2xl border border-white/10 bg-black/70">
        <div ref={stageRef} className="relative aspect-[4/3] w-full">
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
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#050e1a]/75 px-4 text-center">
              <CameraOff className="h-8 w-8 text-muted" aria-hidden="true" />
              <p className="text-xs font-medium text-ink/90">相机尚未启动</p>
              <p className="max-w-xs text-[11px] leading-relaxed text-muted">
                点击下方按钮授权摄像头；需通过 HTTPS 或 localhost 访问。
              </p>
            </div>
          ) : (
            <>
              {/* Subtle targeting frame */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-6 rounded-2xl border border-white/18"
              />

              {/* Live AR corner-tracking quad */}
              {quadPoints && boxSize.width > 0 && boxSize.height > 0 ? (
                <svg
                  aria-hidden="true"
                  viewBox={`0 0 ${boxSize.width} ${boxSize.height}`}
                  className="pointer-events-none absolute inset-0 h-full w-full"
                >
                  <polygon
                    points={quadPoints}
                    fill="rgba(62, 233, 214, 0.14)"
                    stroke="#3ee9d6"
                    strokeWidth="2.5"
                    strokeLinejoin="round"
                  />
                </svg>
              ) : null}

              {/* HUD top metrics */}
              {telemetry ? (
                <div className="pointer-events-none absolute left-3 top-3 flex flex-wrap items-center gap-1.5">
                  <span className="rounded-full bg-[#050e1a]/80 px-2.5 py-1 text-[10px] font-medium tabular text-sonic-soft backdrop-blur-md">
                    {telemetry.fps} fps · {Math.round(telemetry.decodeMs)} ms
                  </span>
                  {telemetry.bytesPerSec > 0 ? (
                    <span className="rounded-full bg-[#050e1a]/80 px-2.5 py-1 text-[10px] font-medium tabular text-beacon backdrop-blur-md">
                      {formatBytes(telemetry.bytesPerSec)}/s
                    </span>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

      {/* Camera Action + Pro Controls Bar */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="btn-light-listen"
          onClick={onStart}
          disabled={scanning || starting}
          className="btn-primary h-11 flex-1 px-4 text-sm"
        >
          {starting ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Camera className="h-4 w-4" aria-hidden="true" />
          )}
          {starting ? "正在启动相机…" : scanning ? "扫描中…" : "启动相机扫码"}
        </button>

        {scanning ? (
          <button
            type="button"
            data-testid="btn-light-stop"
            onClick={onStop}
            className="btn-secondary h-11 px-4 text-sm"
          >
            <Square className="h-4 w-4" aria-hidden="true" />
            停止
          </button>
        ) : null}

        {scanning && capabilities?.torch ? (
          <button
            type="button"
            onClick={onToggleTorch}
            aria-label={torchOn ? "关闭补光灯" : "开启补光灯"}
            className={clsx(
              "btn-secondary h-11 px-3 text-xs",
              torchOn && "border-sonic/50 bg-sonic/15 text-sonic-soft",
            )}
          >
            {torchOn ? (
              <Flashlight className="h-4 w-4" aria-hidden="true" />
            ) : (
              <FlashlightOff className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        ) : null}
      </div>

      {/* Lens Switcher & Zoom Slider */}
      {scanning && (cameras.length > 1 || capabilities?.zoom) ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3 py-2.5">
          {cameras.length > 1 ? (
            <label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted">
              <SwitchCamera className="h-3.5 w-3.5 shrink-0 text-sonic" aria-hidden="true" />
              <select
                aria-label="切换摄像头镜头"
                value={activeDeviceId ?? ""}
                onChange={(e) => onSwitchCamera(e.target.value)}
                className="field h-8 min-w-0 flex-1 px-2 text-xs"
              >
                {cameras.map((cam) => (
                  <option key={cam.deviceId} value={cam.deviceId}>
                    {cam.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {capabilities?.zoom ? (
            <label className="flex items-center gap-2 text-xs text-muted">
              <ZoomIn className="h-3.5 w-3.5 shrink-0 text-beacon" aria-hidden="true" />
              <input
                type="range"
                aria-label="相机变焦"
                min={capabilities.zoom.min}
                max={Math.min(capabilities.zoom.max, 4)}
                step={capabilities.zoom.step}
                value={zoomValue}
                onChange={(e) => onZoomChange(Number(e.target.value))}
                className="w-24 accent-sonic"
              />
              <span className="w-8 text-right text-[11px] tabular text-ink">
                {zoomValue.toFixed(1)}×
              </span>
            </label>
          ) : null}
        </div>
      ) : null}

      {/* Fountain Droplet Progress Visualizer */}
      <div
        data-testid="light-progress"
        aria-live="polite"
        className="mt-3 rounded-2xl border border-white/8 bg-[#050e1a]/60 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular">
          <span className="font-medium text-ink/90">
            {required > 0
              ? `喷泉水滴重组：${received} / ${required} 块`
              : scanning
                ? "等待二维码进入画面…"
                : "准备就绪"}
          </span>
          <span className="text-muted">
            {telemetry && telemetry.etaSec > 0
              ? `预计剩余 ${formatDuration(telemetry.etaSec)}`
              : telemetry && telemetry.bytesPerSec > 0
                ? `${formatBytes(telemetry.bytesPerSec)}/s`
                : "单帧静态码可瞬间完成"}
          </span>
        </div>

        <ProgressBar
          className="mt-2"
          value={received}
          max={Math.max(required, 1)}
          label="光码接收进度"
          tone="beacon"
        />

        <div
          aria-hidden="true"
          className="mt-2.5 grid grid-cols-12 gap-1 sm:grid-cols-24"
        >
          {Array.from({ length: DROPLET_SLOTS }, (_, idx) => (
            <span
              key={idx}
              className={clsx(
                "h-2 rounded-sm transition-colors duration-200",
                idx < filledSlots ? "bg-sonic shadow-[0_0_8px_rgba(62,233,214,0.65)]" : "bg-white/8",
              )}
            />
          ))}
        </div>
      </div>

      {error ? (
        <p className="mt-3 rounded-xl border border-rose-400/30 bg-rose-400/10 px-3 py-2 text-xs leading-relaxed text-rose-200">
          {error}
        </p>
      ) : null}
    </div>
  );
}
