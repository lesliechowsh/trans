import { vi } from "vitest";
import type {
  AcousticReceiveController,
  AcousticReceiveHandlers,
  AcousticSendController,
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
  recommended: "acoustic",
  reason: "Compact text payload fits in the silent ultrasound sweet spot.",
  acousticAllowed: true,
  acousticHardCapBytes: 512,
  acousticEtaSec: {
    "ultra-silent": 2.4,
    "high-silent": 2.4,
    "fast-silent": 1.3,
    "robust-silent": 4.2,
  },
  opticalEtaSec: {
    robust: 0.5,
    balanced: 0.5,
    turbo: 0.5,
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
  textPreview: "你好声传",
  subkind: "text",
};

export const acousticPassReport: LoopbackReport = {
  pass: true,
  transport: "acoustic",
  packetsSent: 1,
  packetsDecoded: 1,
  bytes: 6,
  durationMs: 42,
  sha256: "a".repeat(64),
  leakageDbc: -82.4,
  detail: "声音通道自检通过 · 静音与校验正常",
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

export function makeAcousticSendController(): AcousticSendController {
  return {
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    paused: false,
  };
}

export function makeOpticalSendController(): OpticalSendController {
  return {
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    paused: false,
  };
}

export function makeAcousticReceiveController(): AcousticReceiveController {
  return {
    stop: vi.fn(async () => undefined),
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
  primeAudio: vi.fn(),
  previewTransportAdvice: vi.fn(),
  classifyText: vi.fn(),
  preparePayload: vi.fn(),
  forgetPayload: vi.fn(),
  compressImageFile: vi.fn(),
  inspectIncomingEnvelope: vi.fn(),
  unpackIncomingEnvelope: vi.fn(),
  startAcousticSend: vi.fn(),
  startAcousticReceive: vi.fn(),
  emitAcousticAck: vi.fn(),
  startOpticalSend: vi.fn(),
  startOpticalReceive: vi.fn(),
  runAcousticLoopback: vi.fn(),
  runOpticalLoopback: vi.fn(),
};

export function resetEngineMock(): void {
  engineMock.initCoreRuntime.mockReset().mockResolvedValue(undefined);
  engineMock.primeAudio.mockReset();
  engineMock.previewTransportAdvice
    .mockReset()
    .mockImplementation((bytes: number, _kind: PayloadKind): TransportAdvice => ({
      ...sampleAdvice,
      recommended: bytes > 120 ? "optical" : "acoustic",
      acousticAllowed: bytes <= 512,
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
      data: new TextEncoder().encode("你好声传"),
      text: "你好声传",
      sha256: preparedPayload.sha256,
    },
    subkind: "text",
  });
  engineMock.startAcousticSend
    .mockReset()
    .mockImplementation(async () => makeAcousticSendController());
  engineMock.startAcousticReceive
    .mockReset()
    .mockImplementation(async () => makeAcousticReceiveController());
  engineMock.emitAcousticAck.mockReset().mockResolvedValue(undefined);
  engineMock.startOpticalSend
    .mockReset()
    .mockImplementation(async () => makeOpticalSendController());
  engineMock.startOpticalReceive
    .mockReset()
    .mockImplementation(async () => makeOpticalReceiveController());
  engineMock.runAcousticLoopback.mockReset().mockResolvedValue(acousticPassReport);
  engineMock.runOpticalLoopback.mockReset().mockResolvedValue(opticalPassReport);
}

export function captureAcousticReceiveHandlers(engine: typeof engineMock): {
  handlers: AcousticReceiveHandlers | null;
} {
  const box: { handlers: AcousticReceiveHandlers | null } = { handlers: null };
  engine.startAcousticReceive.mockImplementation(async (handlers: AcousticReceiveHandlers) => {
    box.handlers = handlers;
    return makeAcousticReceiveController();
  });
  return box;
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
