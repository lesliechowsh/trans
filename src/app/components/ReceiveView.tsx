import { useCallback, useEffect, useRef, useState } from "react";
import * as engine from "../engine";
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

export function ReceiveView() {
  const pushToast = useAppStore((state) => state.pushToast);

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

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-4">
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
