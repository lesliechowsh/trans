import { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  CameraOff,
  Flashlight,
  FlashlightOff,
  Loader2,
  ScanLine,
  Square,
  SwitchCamera,
} from "lucide-react";
import clsx from "clsx";
import type {
  OpticalCameraCapabilities,
  OpticalCameraDevice,
  OpticalRxProgress,
  QuadPosition,
} from "../types";
import { ProgressBar, StatusPill } from "./ui";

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
  onStart,
  onStop,
  onSwitchCamera,
  onToggleTorch,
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
  onStart: () => void;
  onStop: () => void;
  onSwitchCamera: (deviceId: string) => void;
  onToggleTorch: () => void;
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
  const pct = required > 0 ? Math.min(100, Math.round((received / required) * 100)) : 0;

  return (
    <div className="glass rounded-3xl p-4 md:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <ScanLine className="h-4 w-4 text-beacon" aria-hidden="true" />
            扫码接收
          </h3>
          <p className="mt-0.5 text-xs text-muted">将摄像头对准发送端屏幕上的二维码</p>
        </div>
        <StatusPill tone={scanning ? "live" : "idle"}>
          {scanning ? "扫描中" : "未开启"}
        </StatusPill>
      </div>

      {/* Camera Viewfinder with Crisp Green Lock Quad */}
      <div className="mt-3 overflow-hidden rounded-2xl border border-white/10 bg-black/70">
        <div ref={stageRef} className="relative aspect-[4/3] w-full">
          <video
            ref={videoRef}
            data-testid="camera-video"
            aria-label="相机预览"
            playsInline
            muted
            autoPlay
            className="h-full w-full object-cover"
          />

          {!scanning ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#050e1a]/75 px-4 text-center">
              <CameraOff className="h-8 w-8 text-muted" aria-hidden="true" />
              <p className="text-xs font-medium text-ink/90">相机尚未开启</p>
              <p className="max-w-xs text-[11px] leading-relaxed text-muted">
                点击下方按钮开启摄像头，对准二维码即可自动接收。
              </p>
            </div>
          ) : (
            <>
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-6 rounded-2xl border border-white/20"
              />
              {quadPoints && boxSize.width > 0 && boxSize.height > 0 ? (
                <svg
                  aria-hidden="true"
                  viewBox={`0 0 ${boxSize.width} ${boxSize.height}`}
                  className="pointer-events-none absolute inset-0 h-full w-full"
                >
                  <polygon
                    points={quadPoints}
                    fill="rgba(74, 222, 155, 0.14)"
                    stroke="#4ade9b"
                    strokeWidth="2.5"
                    strokeLinejoin="round"
                  />
                </svg>
              ) : null}
            </>
          )}
        </div>
      </div>

      {/* Practical Controls Only: Start/Stop, Torch, Lens Switch */}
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
          {starting ? "正在开启相机…" : scanning ? "正在扫描…" : "开启扫码"}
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
            aria-label={torchOn ? "关闭手电筒" : "打开手电筒"}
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
            <span>手电筒</span>
          </button>
        ) : null}
      </div>

      {scanning && cameras.length > 1 ? (
        <div className="mt-2.5 flex items-center gap-2 rounded-2xl border border-white/8 bg-[#050e1a]/55 px-3 py-2">
          <SwitchCamera className="h-3.5 w-3.5 shrink-0 text-sonic" aria-hidden="true" />
          <label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted">
            <span className="shrink-0">切换镜头</span>
            <select
              aria-label="切换镜头"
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
        </div>
      ) : null}

      {/* Simple Progress Bar */}
      <div
        data-testid="light-progress"
        aria-live="polite"
        className="mt-3 rounded-2xl border border-white/8 bg-[#050e1a]/60 px-3.5 py-2.5"
      >
        <div className="flex items-center justify-between text-xs tabular">
          <span className="font-medium text-ink/90">
            {required > 0
              ? `正在接收 · ${pct}%`
              : scanning
                ? "请将二维码对准取景框…"
                : "对准发送端二维码即可接收"}
          </span>
        </div>
        {required > 0 ? (
          <ProgressBar
            className="mt-2"
            value={received}
            max={Math.max(required, 1)}
            label="扫码接收进度"
            tone="beacon"
          />
        ) : null}
      </div>

      {error ? (
        <p className="mt-3 rounded-xl border border-rose-400/30 bg-rose-400/10 px-3 py-2 text-xs leading-relaxed text-rose-200">
          {error}
        </p>
      ) : null}
    </div>
  );
}
