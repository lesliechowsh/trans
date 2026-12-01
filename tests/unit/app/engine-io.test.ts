// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startOpticalReceive } from "../../../src/app/engine";

interface FakeTrack {
  stop: ReturnType<typeof vi.fn>;
  getCapabilities?: () => MediaTrackCapabilities;
  getSettings?: () => MediaTrackSettings;
  applyConstraints?: (constraints?: MediaTrackConstraints) => Promise<void>;
}

interface FakeStream {
  getTracks: () => FakeTrack[];
  getVideoTracks: () => FakeTrack[];
}

class FakeWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
}

function installGetUserMedia(impl: () => Promise<FakeStream>): ReturnType<typeof vi.fn> {
  const getUserMedia = vi.fn(impl);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia, enumerateDevices: vi.fn(async () => []) },
  });
  return getUserMedia;
}

function makeVideo(): HTMLVideoElement {
  const video = document.createElement("video");
  Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: 480 });
  video.play = vi.fn().mockResolvedValue(undefined) as unknown as HTMLVideoElement["play"];
  return video;
}

function makeTrack(): FakeTrack {
  return {
    stop: vi.fn(),
    getCapabilities: () => ({}),
    getSettings: () => ({ deviceId: "cam-1" }),
    applyConstraints: vi.fn(async () => undefined),
  };
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
const originalWorker = globalThis.Worker;

beforeEach(() => {
  vi.restoreAllMocks();
  (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
});

afterEach(() => {
  (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
  }
});

describe("optical receive cleanup", () => {
  it("stops the camera if aborted while getUserMedia is pending", async () => {
    let resolveStream!: (stream: FakeStream) => void;
    const getUserMedia = installGetUserMedia(
      () =>
        new Promise<FakeStream>((resolve) => {
          resolveStream = resolve;
        }),
    );
    const track = makeTrack();
    const stream: FakeStream = { getTracks: () => [track], getVideoTracks: () => [track] };
    const video = makeVideo();
    const abort = new AbortController();

    const pending = startOpticalReceive(video, {}, { signal: abort.signal, preferNative: false });
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    abort.abort();
    resolveStream(stream);

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject ?? null).toBeNull();
  });

  it("releases the camera when the scan loop throws and keeps stop() idempotent", async () => {
    const track = makeTrack();
    const stream: FakeStream = { getTracks: () => [track], getVideoTracks: () => [track] };
    installGetUserMedia(async () => stream);
    const video = makeVideo();

    const ctx = {
      drawImage: vi.fn(() => {
        throw new Error("synthetic draw failure");
      }),
      getImageData: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );

    const onError = vi.fn();
    const controller = await startOpticalReceive(video, { onError }, { preferNative: false });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(onError).toHaveBeenCalledWith("synthetic draw failure");
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBeNull();

    await controller.stop();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});
