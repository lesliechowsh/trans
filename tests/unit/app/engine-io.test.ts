// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLightReceive } from "../../../src/app/engine";

type Track = { stop: ReturnType<typeof vi.fn> };
type FakeStream = { getTracks: () => Track[] };

function installGetUserMedia(impl: () => Promise<FakeStream>): ReturnType<typeof vi.fn> {
  const getUserMedia = vi.fn(impl);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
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

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
  }
});

describe("light receive cleanup", () => {
  it("stops the camera if aborted while getUserMedia is pending", async () => {
    let resolveStream!: (stream: FakeStream) => void;
    installGetUserMedia(
      () =>
        new Promise<FakeStream>((resolve) => {
          resolveStream = resolve;
        }),
    );
    const track: Track = { stop: vi.fn() };
    const stream: FakeStream = { getTracks: () => [track] };
    const video = makeVideo();
    const abort = new AbortController();

    const pending = startLightReceive(video, {}, { signal: abort.signal });
    abort.abort();
    resolveStream(stream);

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(track.stop).toHaveBeenCalledTimes(1);
    // srcObject was never assigned (abort landed before video.play()).
    expect(video.srcObject ?? null).toBeNull();
  });

  it("releases the camera when the scan loop throws and keeps stop() idempotent", async () => {
    const track: Track = { stop: vi.fn() };
    const stream: FakeStream = { getTracks: () => [track] };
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
    const controller = await startLightReceive(video, { onError });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(onError).toHaveBeenCalledWith("synthetic draw failure");
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBeNull();

    await controller.stop();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});
