import { vi } from "vitest";
import type {
  LoopbackReport,
  OpticalReceiveController,
  OpticalReceiveHandlers,
  OpticalSendController,
  PayloadKind,
  PreparedSendPayload,
  TextSubkind,
  TransportAdvice,
} from "../../../src/app/types";

export const sampleAdvice: TransportAdvice = {
  recommended: "optical",
  reason: "Compact text payload fits in a single static QR frame (robust).",
  opticalDensity: "robust",
  opticalFraming: "static-qr",
  opticalEtaSec: {
    robust: 0.2,
    balanced: 0.2,
    turbo: 0.2,
  },
};

export const preparedPayload: PreparedSendPayload = {
  id: "test-payload",
  metadata: {
    kind: "text",
    name: "clipboard.txt",
    mime: "text/plain",
    createdAt: 1_700_000_000_000,
    originalBytes: 12,
    compressedBytes: 56,
    compression: "none",
    encrypted: false,
  },
  sha256: "a".repeat(64),
  advice: sampleAdvice,
  textPreview: "你好光传",
  subkind: "text",
};

export const opticalPassReport: LoopbackReport = {
  pass: true,
  transport: "optical",
  packetsSent: 4,
  packetsDecoded: 4,
  bytes: 1680,
  durationMs: 68,
  sha256: "b".repeat(64),
  detail: "扫码通道自检通过（4/4 帧校验一致）",
};

export function makeOpticalSendController(): OpticalSendController {
  return {
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    paused: false,
  };
}

export function makeOpticalReceiveController(): OpticalReceiveController {
  return {
    stop: vi.fn(async () => undefined),
    capabilities: { torch: false, zoom: null, continuousFocus: true },
    activeDeviceId: "cam-1",
    listCameras: vi.fn(async () => [
      { deviceId: "cam-1", label: "后置主摄", facing: "environment" as const },
    ]),
    switchCamera: vi.fn(async () => ({ torch: false, zoom: null, continuousFocus: true })),
    setTorch: vi.fn(async () => true),
  };
}

export const engineMock = {
  initCoreRuntime: vi.fn(),
  previewTransportAdvice: vi.fn(),
  classifyText: vi.fn(),
  preparePayload: vi.fn(),
  forgetPayload: vi.fn(),
  compressImageFile: vi.fn(),
  inspectIncomingEnvelope: vi.fn(),
  unpackIncomingEnvelope: vi.fn(),
  startOpticalSend: vi.fn(),
  startOpticalReceive: vi.fn(),
  runOpticalLoopback: vi.fn(),
};

export function resetEngineMock(): void {
  engineMock.initCoreRuntime.mockReset().mockResolvedValue(undefined);
  engineMock.previewTransportAdvice
    .mockReset()
    .mockImplementation((bytes: number, _kind: PayloadKind): TransportAdvice => ({
      ...sampleAdvice,
      opticalFraming: bytes <= 340 ? "static-qr" : "fountain-qr",
    }));
  engineMock.classifyText.mockReset().mockImplementation((text: string): TextSubkind => {
    const trimmed = text.trim();
    if (/^https?:\/\//i.test(trimmed)) return "url";
    if (/^\d{4,8}$/.test(trimmed)) return "otp";
    return "text";
  });
  engineMock.preparePayload.mockReset().mockResolvedValue(preparedPayload);
  engineMock.forgetPayload.mockReset();
  engineMock.compressImageFile.mockReset().mockImplementation(async (file: File) => ({
    data: new Uint8Array(await file.arrayBuffer()),
    name: file.name,
    mime: file.type || "application/octet-stream",
    originalSize: file.size,
    size: file.size,
    compressed: false,
  }));
  engineMock.inspectIncomingEnvelope.mockReset().mockReturnValue({
    metadata: preparedPayload.metadata,
    needsPassphrase: false,
    sha256: preparedPayload.sha256,
  });
  engineMock.unpackIncomingEnvelope.mockReset().mockResolvedValue({
    ok: true,
    payload: {
      metadata: preparedPayload.metadata,
      data: new TextEncoder().encode("你好光传"),
      text: "你好光传",
      sha256: preparedPayload.sha256,
    },
    subkind: "text",
  });
  engineMock.startOpticalSend
    .mockReset()
    .mockImplementation(async () => makeOpticalSendController());
  engineMock.startOpticalReceive
    .mockReset()
    .mockImplementation(async () => makeOpticalReceiveController());
  engineMock.runOpticalLoopback.mockReset().mockResolvedValue(opticalPassReport);
}

export function captureOpticalReceiveHandlers(engine: typeof engineMock): {
  handlers: OpticalReceiveHandlers | null;
} {
  const box: { handlers: OpticalReceiveHandlers | null } = { handlers: null };
  engine.startOpticalReceive.mockImplementation(
    async (_video: HTMLVideoElement, handlers: OpticalReceiveHandlers) => {
      box.handlers = handlers;
      return makeOpticalReceiveController();
    },
  );
  return box;
}

export function installClipboardMock(
  overrides: Partial<{
    readText: ReturnType<typeof vi.fn>;
    writeText: ReturnType<typeof vi.fn>;
    read: ReturnType<typeof vi.fn>;
  }> = {},
) {
  const clipboard = {
    readText: overrides.readText ?? vi.fn().mockResolvedValue(""),
    writeText: overrides.writeText ?? vi.fn().mockResolvedValue(undefined),
    read: overrides.read ?? vi.fn().mockResolvedValue([]),
  };
  Object.defineProperty(navigator, "clipboard", {
    value: clipboard,
    configurable: true,
  });
  return clipboard;
}
