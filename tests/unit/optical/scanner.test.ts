// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpticalScanner } from "../../../src/optical/rx-scanner";

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() {
    FakeWorker.instances.push(this);
  }
}

const originalWorker = globalThis.Worker;
const originalBarcodeDetector = (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;

beforeEach(() => {
  FakeWorker.instances = [];
  (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
});

afterEach(() => {
  vi.restoreAllMocks();
  (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
  if (originalBarcodeDetector !== undefined) {
    (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = originalBarcodeDetector;
  } else {
    delete (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
  }
});

describe("OpticalScanner native-to-WASM auto fallback", () => {
  it("falls back to zxing-wasm worker after 20 consecutive native BarcodeDetector misses", async () => {
    const detect = vi.fn(async () => []);
    class FakeBarcodeDetector {
      static async getSupportedFormats() {
        return ["qr_code"];
      }
      detect = detect;
    }
    (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = FakeBarcodeDetector;

    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const ctx = {
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({
        data: new Uint8ClampedArray(640 * 480 * 4),
        width: 640,
        height: 480,
      })),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );

    const video = document.createElement("video");
    Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
    Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: 480 });

    const scanner = new OpticalScanner(video, { preferNative: true });
    const initialEngine = await scanner.start();
    expect(initialEngine).toBe("native");
    expect(FakeWorker.instances.length).toBe(0);

    // Pump 20 frames through native BarcodeDetector (all empty misses)
    for (let i = 0; i < 20; i++) {
      const cb = rafQueue.shift();
      expect(cb).toBeDefined();
      cb!(i * 33);
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(detect).toHaveBeenCalledTimes(20);
    expect(scanner.engine).toBe("zxing-wasm");
    expect(FakeWorker.instances.length).toBe(1);

    // Next frame should go to the zxing-wasm worker, not native BarcodeDetector
    const nextCb = rafQueue.shift();
    expect(nextCb).toBeDefined();
    nextCb!(700);
    expect(detect).toHaveBeenCalledTimes(20);
    expect(FakeWorker.instances[0]!.postMessage).toHaveBeenNthCalledWith(1, { type: "warmup" });
    expect(FakeWorker.instances[0]!.postMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: "decode" }),
      expect.any(Array),
    );

    scanner.stop();
  });
});
