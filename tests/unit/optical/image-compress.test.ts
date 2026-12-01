import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FAST_IMAGE_TARGET_BYTES,
  MAX_IMAGE_SOURCE_BYTES,
  buildOpticalFramesOffThread,
  compressImageDirect,
  compressImageFast,
  computeScaledDimensions,
  disposePipelineWorker,
  packPayloadOffThread,
  rewriteImageExtension,
  unpackPayloadOffThread,
} from "../../../src/optical";
import {
  PassphraseRequiredError,
  WrongPassphraseError,
} from "../../../src/core/pipeline";
import { decodeOpticalText } from "../../../src/core/optical";

interface EncodeCall {
  readonly width: number;
  readonly height: number;
  readonly type: string;
  readonly quality: number;
}

function makeFakeOffscreenEnv(options: {
  sourceWidth: number;
  sourceHeight: number;
  webpSupported: boolean;
  encode: (call: EncodeCall) => Blob;
}) {
  const calls: EncodeCall[] = [];
  const drawCalls: Array<{ width: number; height: number; fillStyle?: string }> = [];
  let bitmapClosed = false;

  class FakeOffscreenCanvas {
    width: number;
    height: number;
    private lastFillStyle = "";

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }

    getContext(kind: string) {
      if (kind !== "2d") return null;
      return {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: "high",
        set fillStyle(val: string) {
          // track fill style for JPEG white matte checks
          selfRef.lastFillStyle = val;
        },
        get fillStyle() {
          return selfRef.lastFillStyle;
        },
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        drawImage: (_src: unknown, _x: number, _y: number, w: number, h: number) => {
          drawCalls.push({ width: w, height: h, fillStyle: selfRef.lastFillStyle });
        },
      };
    }

    async convertToBlob(opts?: { type?: string; quality?: number }): Promise<Blob> {
      const reqType = opts?.type ?? "image/png";
      const quality = opts?.quality ?? 0.92;
      if (this.width === 1 && this.height === 1 && reqType === "image/webp") {
        // 1x1 codec capability probe
        return options.webpSupported
          ? new Blob([new Uint8Array(12)], { type: "image/webp" })
          : new Blob([new Uint8Array(12)], { type: "image/png" });
      }
      const call: EncodeCall = {
        width: this.width,
        height: this.height,
        type: reqType,
        quality,
      };
      calls.push(call);
      return options.encode(call);
    }
  }

  let selfRef: { lastFillStyle: string } = { lastFillStyle: "" };
  const OrigCtor = FakeOffscreenCanvas;
  class TrackedOffscreenCanvas extends OrigCtor {
    constructor(w: number, h: number) {
      super(w, h);
      selfRef = this as unknown as { lastFillStyle: string };
    }
  }

  const fakeCreateImageBitmap = vi.fn(async () => ({
    width: options.sourceWidth,
    height: options.sourceHeight,
    close: () => {
      bitmapClosed = true;
    },
  }));

  vi.stubGlobal("OffscreenCanvas", TrackedOffscreenCanvas);
  vi.stubGlobal("createImageBitmap", fakeCreateImageBitmap);

  return {
    calls,
    drawCalls,
    isBitmapClosed: () => bitmapClosed,
  };
}

describe("optical/image-compress helpers", () => {
  afterEach(() => {
    disposePipelineWorker();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("exports expected source and fast target byte budgets", () => {
    expect(MAX_IMAGE_SOURCE_BYTES).toBe(25 * 1024 * 1024);
    expect(FAST_IMAGE_TARGET_BYTES).toBe(80 * 1024);
  });

  it("scales dimensions preserving aspect ratio without upscaling", () => {
    expect(computeScaledDimensions(4000, 3000, 1440)).toEqual({ width: 1440, height: 1080 });
    expect(computeScaledDimensions(2000, 4000, 1080)).toEqual({ width: 540, height: 1080 });
    expect(computeScaledDimensions(800, 600, 1440)).toEqual({ width: 800, height: 600 });
    expect(computeScaledDimensions(0, -10, 1440)).toEqual({ width: 1, height: 1 });
  });

  it("rewrites image extensions cleanly for transcoded MIME types", () => {
    expect(rewriteImageExtension("IMG_1234.PNG", "image/webp")).toBe("IMG_1234.webp");
    expect(rewriteImageExtension("photo.heic", "image/jpeg")).toBe("photo.jpg");
    expect(rewriteImageExtension("vacation.2026.jpeg", "image/webp")).toBe("vacation.2026.webp");
    expect(rewriteImageExtension("clipboard", "image/webp")).toBe("clipboard.webp");
    expect(rewriteImageExtension("   ", "image/jpeg")).toBe("image.jpg");
    expect(rewriteImageExtension("diagram.png", "application/octet-stream")).toBe("diagram.png");
  });

  it("steps down maxEdge and quality until output fits targetBytes and stops early", async () => {
    const env = makeFakeOffscreenEnv({
      sourceWidth: 4032,
      sourceHeight: 3024,
      webpSupported: true,
      encode: ({ width, quality, type }) => {
        // Simulate realistic size drop across 1440@0.78 -> 1440@0.62 -> 1080@0.62 -> 1080@0.48
        let size = 140_000;
        if (width === 1440 && quality <= 0.62) size = 105_000;
        if (width === 1080 && quality <= 0.62) size = 72_000;
        if (width === 1080 && quality <= 0.48) size = 48_000;
        return new Blob([new Uint8Array(size)], { type });
      },
    });

    const source = new File([new Uint8Array(400_000)], "IMG_0001.HEIC", { type: "image/heic" });
    const res = await compressImageFast(source);

    expect(res.compressed).toBe(true);
    expect(res.mime).toBe("image/webp");
    expect(res.name).toBe("IMG_0001.webp");
    expect(res.originalSize).toBe(400_000);
    expect(res.size).toBe(72_000);
    expect(res.data.byteLength).toBe(72_000);
    // Stopped at step 3 (1080 @ 0.62) because 72 KB <= 80 KB target — did not run step 4!
    expect(env.calls.map((c) => [c.width, c.quality])).toEqual([
      [1440, 0.78],
      [1440, 0.62],
      [1080, 0.62],
    ]);
    expect(env.isBitmapClosed()).toBe(true);
  });

  it("falls back automatically to image/jpeg when WebP probe returns image/png (Safari)", async () => {
    const env = makeFakeOffscreenEnv({
      sourceWidth: 2400,
      sourceHeight: 1800,
      webpSupported: false,
      encode: ({ type }) => new Blob([new Uint8Array(64_000)], { type }),
    });

    const source = new File([new Uint8Array(300_000)], "screenshot.png", { type: "image/png" });
    const res = await compressImageDirect(source);

    expect(res.compressed).toBe(true);
    expect(res.mime).toBe("image/jpeg");
    expect(res.name).toBe("screenshot.jpg");
    expect(res.size).toBe(64_000);
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0]!.type).toBe("image/jpeg");
    expect(env.drawCalls[0]?.fillStyle).toBe("#ffffff");
  });

  it("never returns output larger than the original image", async () => {
    makeFakeOffscreenEnv({
      sourceWidth: 640,
      sourceHeight: 480,
      webpSupported: true,
      encode: ({ type }) => new Blob([new Uint8Array(50_000)], { type }),
    });

    const originalBytes = new Uint8Array(24_000).fill(0x5a);
    const source = new File([originalBytes], "tiny.webp", { type: "image/webp" });
    const res = await compressImageDirect(source);

    expect(res.compressed).toBe(false);
    expect(res.name).toBe("tiny.webp");
    expect(res.mime).toBe("image/webp");
    expect(res.size).toBe(24_000);
    expect(res.data).toEqual(originalBytes);
  });

  it("returns original bytes cleanly for empty input or missing canvas APIs", async () => {
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.stubGlobal("document", undefined);

    const empty = new File([], "empty.png", { type: "image/png" });
    const emptyRes = await compressImageDirect(empty);
    expect(emptyRes.compressed).toBe(false);
    expect(emptyRes.size).toBe(0);

    const raw = new File([new Uint8Array([1, 2, 3, 4])], "photo.jpg", { type: "image/jpeg" });
    const noCanvasRes = await compressImageDirect(raw);
    expect(noCanvasRes.compressed).toBe(false);
    expect(noCanvasRes.name).toBe("photo.jpg");
    expect(noCanvasRes.data).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
});

describe("optical/pipeline-client off-thread APIs (direct fallback)", () => {
  afterEach(() => {
    disposePipelineWorker();
    vi.unstubAllGlobals();
  });

  it("packs, unpacks (with encryption errors), and builds single & fountain optical frames", async () => {
    vi.stubGlobal("Worker", undefined);

    const packed = await packPayloadOffThread(
      { kind: "text", text: "Hello SonicDrop off-thread pipeline!" },
      { passphrase: "secret-pin" },
    );
    expect(packed.metadata.encrypted).toBe(true);

    await expect(unpackPayloadOffThread(packed.bytes)).rejects.toBeInstanceOf(
      PassphraseRequiredError,
    );
    await expect(
      unpackPayloadOffThread(packed.bytes, { passphrase: "wrong" }),
    ).rejects.toBeInstanceOf(WrongPassphraseError);

    const unpacked = await unpackPayloadOffThread(packed.bytes, { passphrase: "secret-pin" });
    expect(unpacked.text).toBe("Hello SonicDrop off-thread pipeline!");

    // Single-frame optical encoding
    const singleFrames = await buildOpticalFramesOffThread(packed, "robust");
    expect(singleFrames).toHaveLength(1);
    const decodedSingle = decodeOpticalText(singleFrames[0]!);
    expect(decodedSingle?.kind).toBe("single");
    expect(decodedSingle?.payload).toEqual(packed.bytes);

    // Multi-frame fountain optical encoding with incompressible high-entropy payload
    const highEntropy = new Uint8Array(2400);
    let state = 0x12345678;
    for (let i = 0; i < highEntropy.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      highEntropy[i] = (state >>> 24) & 0xff;
    }
    const largePacked = await packPayloadOffThread({
      kind: "file",
      data: highEntropy,
      name: "blob.bin",
      mime: "application/octet-stream",
    });
    const fountainFrames = await buildOpticalFramesOffThread(largePacked, "balanced");
    expect(fountainFrames.length).toBeGreaterThan(2);
    expect(decodeOpticalText(fountainFrames[0]!)?.kind).toBe("fountain");
  });

  it("uses Worker path when available, reconstructs typed errors, and falls back on unsupported OffscreenCanvas", async () => {
    const postedTypes: string[] = [];

    class MockPipelineWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;

      postMessage(msg: { type: string; requestId: number }) {
        postedTypes.push(msg.type);
        queueMicrotask(() => {
          if (msg.type === "compress-image") {
            this.onmessage?.({
              data: { type: "compress-image-unsupported", requestId: msg.requestId },
            } as MessageEvent);
          } else if (msg.type === "unpack") {
            this.onmessage?.({
              data: {
                type: "error",
                requestId: msg.requestId,
                errorName: "WrongPassphraseError",
                message: "Wrong passphrase",
              },
            } as MessageEvent);
          } else if (msg.type === "build-optical-frames") {
            this.onmessage?.({
              data: {
                type: "optical-frames-result",
                requestId: msg.requestId,
                frames: ["SD2S:MOCK"],
              },
            } as MessageEvent);
          }
        });
      }

      terminate = vi.fn();
    }

    vi.stubGlobal("Worker", MockPipelineWorker);
    makeFakeOffscreenEnv({
      sourceWidth: 1600,
      sourceHeight: 1200,
      webpSupported: true,
      encode: ({ type }) => new Blob([new Uint8Array(32_000)], { type }),
    });

    // Worker reports compress-image-unsupported -> seamlessly falls back to main-thread compressImageDirect
    const img = new File([new Uint8Array(200_000)], "pic.png", { type: "image/png" });
    const compressed = await compressImageFast(img);
    expect(compressed.compressed).toBe(true);
    expect(compressed.name).toBe("pic.webp");
    expect(compressed.size).toBe(32_000);

    // Worker error name reconstructs WrongPassphraseError instance
    await expect(unpackPayloadOffThread(new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );

    // Worker returns optical frames directly
    const frames = await buildOpticalFramesOffThread({
      bytes: new Uint8Array([1, 2, 3]),
      metadata: {
        kind: "text",
        createdAt: 0,
        originalBytes: 3,
        compressedBytes: 3,
        compression: "none",
        encrypted: false,
      },
      sha256: "0".repeat(64),
      advice: {
        recommended: "acoustic",
        reason: "",
        acousticEtaSec: {
          "ultra-silent": 1,
          "high-silent": 1,
          "fast-silent": 1,
          "robust-silent": 1,
        },
        opticalEtaSec: { robust: 1, balanced: 1, turbo: 1 },
        acousticAllowed: true,
        acousticHardCapBytes: 512,
      },
    });
    expect(frames).toEqual(["SD2S:MOCK"]);
    expect(postedTypes).toEqual(["compress-image", "unpack", "build-optical-frames"]);
  });
});
