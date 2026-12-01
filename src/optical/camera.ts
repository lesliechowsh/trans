/**
 * Pro camera controller for optical scanning:
 * - Multi-lens rear camera switching (fixes iPhone ultra-wide close-focus blur)
 * - Feature-detected Torch, Zoom, and Continuous Autofocus controls
 * - Abort-safe stream acquisition and idempotent teardown
 */

import type { OpticalCameraCapabilities, OpticalCameraDevice } from "./types";

interface ExtendedMediaTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  zoom?: { min?: number; max?: number; step?: number };
  focusMode?: readonly string[];
}

interface ExtendedMediaTrackConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  zoom?: number;
  focusMode?: string;
}

export interface OpenCameraOptions {
  readonly deviceId?: string;
  readonly facingMode?: "environment" | "user";
  readonly idealWidth?: number;
  readonly idealHeight?: number;
  readonly idealFps?: number;
  readonly signal?: AbortSignal;
}

export interface CameraSession {
  readonly stream: MediaStream;
  readonly track: MediaStreamTrack;
  readonly deviceId: string | null;
  readonly capabilities: OpticalCameraCapabilities;
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function readTrackCapabilities(track: MediaStreamTrack): OpticalCameraCapabilities {
  if (typeof track.getCapabilities !== "function") {
    return { torch: false, zoom: null, continuousFocus: false };
  }
  try {
    const raw = track.getCapabilities() as ExtendedMediaTrackCapabilities;
    const zoom =
      raw.zoom &&
      typeof raw.zoom.min === "number" &&
      typeof raw.zoom.max === "number" &&
      raw.zoom.max > raw.zoom.min
        ? {
            min: raw.zoom.min,
            max: raw.zoom.max,
            step: typeof raw.zoom.step === "number" && raw.zoom.step > 0 ? raw.zoom.step : 0.1,
          }
        : null;
    const continuousFocus =
      Array.isArray(raw.focusMode) && raw.focusMode.includes("continuous");
    return {
      torch: Boolean(raw.torch),
      zoom,
      continuousFocus,
    };
  } catch {
    return { torch: false, zoom: null, continuousFocus: false };
  }
}

function classifyFacing(label: string): "environment" | "user" | "unknown" {
  const lower = label.toLowerCase();
  if (/(back|rear|environment|world|广角|长焦|后置|主摄)/.test(lower)) {
    return "environment";
  }
  if (/(front|user|facetime|selfie|前置)/.test(lower)) {
    return "user";
  }
  return "unknown";
}

/** Apply continuous autofocus when supported by the camera track. */
export async function applyContinuousFocus(track: MediaStreamTrack): Promise<boolean> {
  const caps = readTrackCapabilities(track);
  if (!caps.continuousFocus) return false;
  try {
    const constraint: ExtendedMediaTrackConstraintSet = { focusMode: "continuous" };
    await track.applyConstraints({ advanced: [constraint] });
    return true;
  } catch {
    return false;
  }
}

/** Toggle camera flashlight/torch when supported. */
export async function setTorch(track: MediaStreamTrack, enabled: boolean): Promise<boolean> {
  const caps = readTrackCapabilities(track);
  if (!caps.torch) return false;
  try {
    const constraint: ExtendedMediaTrackConstraintSet = { torch: enabled };
    await track.applyConstraints({ advanced: [constraint] });
    return true;
  } catch {
    return false;
  }
}

/** Set optical/digital zoom clamped to the track's advertised range. */
export async function setZoom(track: MediaStreamTrack, zoom: number): Promise<boolean> {
  const caps = readTrackCapabilities(track);
  if (!caps.zoom || !Number.isFinite(zoom)) return false;
  const clamped = Math.max(caps.zoom.min, Math.min(caps.zoom.max, zoom));
  try {
    const constraint: ExtendedMediaTrackConstraintSet = { zoom: clamped };
    await track.applyConstraints({ advanced: [constraint] });
    return true;
  } catch {
    return false;
  }
}

/** Enumerate available video input devices (labels require prior camera permission). */
export async function listVideoDevices(): Promise<OpticalCameraDevice[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((device) => device.kind === "videoinput")
      .map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `摄像头 ${index + 1}`,
        facing: classifyFacing(device.label),
      }));
  } catch {
    return [];
  }
}

/** Stop all tracks on a camera session or MediaStream idempotently. */
export function stopCamera(session: CameraSession | MediaStream | null | undefined): void {
  if (!session) return;
  const stream = "stream" in session ? session.stream : session;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* ignore teardown errors */
    }
  }
}

/** Open a camera stream with high-resolution scanning defaults and continuous autofocus. */
export async function openCamera(options: OpenCameraOptions = {}): Promise<CameraSession> {
  if (options.signal?.aborted) throw createAbortError();
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("当前浏览器不支持摄像头访问，请使用最新版 Chrome / Edge / Safari。");
  }

  const videoConstraints: MediaTrackConstraints = {
    ...(options.deviceId
      ? { deviceId: { exact: options.deviceId } }
      : { facingMode: { ideal: options.facingMode ?? "environment" } }),
    width: { ideal: options.idealWidth ?? 1920 },
    height: { ideal: options.idealHeight ?? 1080 },
    frameRate: { ideal: options.idealFps ?? 30, max: 60 },
  };

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: videoConstraints,
  });

  if (options.signal?.aborted) {
    stopCamera(stream);
    throw createAbortError();
  }

  const track = stream.getVideoTracks()[0];
  if (!track) {
    stopCamera(stream);
    throw new Error("未能获取到可用的视频轨道。");
  }

  await applyContinuousFocus(track);
  const settings = typeof track.getSettings === "function" ? track.getSettings() : undefined;

  return {
    stream,
    track,
    deviceId: settings?.deviceId ?? options.deviceId ?? null,
    capabilities: readTrackCapabilities(track),
  };
}

/**
 * Switch to a different camera lens/device. Stops the current stream first
 * because mobile Safari/Android reject concurrent camera acquisitions.
 */
export async function switchCamera(
  current: CameraSession | null,
  nextDeviceId: string,
  options: Omit<OpenCameraOptions, "deviceId"> = {},
): Promise<CameraSession> {
  stopCamera(current);
  return openCamera({ ...options, deviceId: nextDeviceId });
}
