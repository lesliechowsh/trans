import { vi } from "vitest";
import type {
  AcousticReceiveController,
  AcousticReceiveHandlers,
  AcousticSendController,
  HardwareDiagnosis,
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
  reason: "短文本优先使用无声超声波",
  acousticAllowed: true,
  acousticHardCapBytes: 4096,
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
  bytes: 38,
  durationMs: 42,
  sha256: "a".repeat(64),
  leakageDbc: -82.4,
  detail: "19.0 kHz 无声回环通过 · 17.5 kHz 以下泄漏 -82.4 dBc · SHA-256 一致",
};

export const opticalPassReport: LoopbackReport = {
  pass: true,
  transport: "optical",
  packetsSent: 4,
  packetsDecoded: 4,
  bytes: 1680,
  durationMs: 68,
  sha256: "b".repeat(64),
  detail: "4/4 帧 Base45 光码经 ZXing WASM 解码并重组，SHA-256 一致",
};

export const hwOkDiagnosis: HardwareDiagnosis = {
  status: "ok",
  summary: "麦克风就绪（48000 Hz），18–22 kHz 超声波通道正常。",
  suggestOptical: false,
  ultrasonicFloorDb: -86,
  voiceBandDb: -68,
  snrDb: 12,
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
    setFps: vi.fn(),
    switchDensity: vi.fn(async () => undefined),
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    paused: false,
  };
}

export function makeAcousticReceiveController(): AcousticReceiveController {
  return {
    stop: vi.fn(async () => undefined),
    runHardwareCheck: vi.fn(async () => hwOkDiagnosis),
  };
}

export function makeOpticalReceiveController(): OpticalReceiveController {
  return {
    stop: vi.fn(async () => undefined),
    capabilities: { torch: false, zoom: null, continuousFocus: true },
    activeDeviceId: "cam-1",
    engine: "zxing-wasm",
    listCameras: vi.fn(async () => [{ deviceId: "cam-1", label: "后置主摄", facing: "environment" as const }]),
    switchCamera: vi.fn(async () => ({ torch: false, zoom: null, continuousFocus: true })),
    setTorch: vi.fn(async () => true),
    setZoom: vi.fn(async () => true),
  };
}

export const engineMock = {
  initCoreRuntime: vi.fn(),
  primeAudio: vi.fn(),
  playSilentCalibration: vi.fn(),
  previewTransportAdvice: vi.fn(),
  classifyText: vi.fn(),
  preparePayload: vi.fn(),
  forgetPayload: vi.fn(),
  compressImageFile: vi.fn(),
  inspectIncomingEnvelope: vi.fn(),
  unpackIncomingEnvelope: vi.fn(),
  startAcousticSend: vi.fn(),
  startAcousticReceive: vi.fn(),
  startOpticalSend: vi.fn(),
  startOpticalReceive: vi.fn(),
  renderQrPlaceholder: vi.fn(),
  runAcousticLoopback: vi.fn(),
  runOpticalLoopback: vi.fn(),
};

export function resetEngineMock(): void {
  engineMock.initCoreRuntime.mockReset().mockResolvedValue(undefined);
  engineMock.primeAudio.mockReset();
  engineMock.playSilentCalibration.mockReset().mockResolvedValue({ ok: true });
  engineMock.previewTransportAdvice
    .mockReset()
    .mockImplementation((bytes: number, _kind: PayloadKind): TransportAdvice => ({
      ...sampleAdvice,
      recommended: bytes > 150 ? "optical" : "acoustic",
      acousticAllowed: bytes <= 4096,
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
  engineMock.startOpticalSend
    .mockReset()
    .mockImplementation(async () => makeOpticalSendController());
  engineMock.startOpticalReceive
    .mockReset()
    .mockImplementation(async () => makeOpticalReceiveController());
  engineMock.renderQrPlaceholder.mockReset();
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
