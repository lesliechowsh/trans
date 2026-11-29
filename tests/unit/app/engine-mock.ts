import { vi } from "vitest";
import type {
  LoopbackReport,
  PreparedMessage,
  ReceiveController,
  ReceiveHandlers,
  SoundSendController,
} from "../../../src/app/types";

export const preparedMessage: PreparedMessage = {
  id: "test-message",
  kind: "text",
  name: "clipboard.txt",
  mime: "text/plain",
  size: 12,
  text: "你好声传",
  sha256: "a".repeat(64),
  packetCount: 1,
  scheduledCount: 1,
  createdAt: 1_700_000_000_000,
};

export const soundPassReport: LoopbackReport = {
  pass: true,
  transport: "sound",
  packetsSent: 3,
  packetsDecoded: 3,
  bytes: 1670,
  durationMs: 42,
  snrDb: 12,
  sha256: "a".repeat(64),
  detail: "3/3 个数据包解码成功，SHA-256 校验一致",
};

export const lightPassReport: LoopbackReport = {
  pass: true,
  transport: "light",
  packetsSent: 3,
  packetsDecoded: 3,
  bytes: 1670,
  durationMs: 64,
  sha256: "a".repeat(64),
  detail: "3/3 帧二维码渲染并解码成功，SHA-256 校验一致",
};

export function makeSoundController(): SoundSendController {
  return {
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    paused: false,
  };
}

export function makeReceiveController(): ReceiveController {
  return { stop: vi.fn(async () => undefined) };
}

/**
 * Runtime mock for `src/app/engine` used by UI tests. Components import the
 * engine by name; tests override individual behaviour as needed.
 */
export const engineMock = {
  primeAudio: vi.fn(),
  playAudibleCheck: vi.fn(),
  prepareText: vi.fn(),
  prepareBytes: vi.fn(),
  forget: vi.fn(),
  compressImage: vi.fn(),
  estimateSoundDuration: vi.fn(),
  estimateOpticalDuration: vi.fn(),
  startSoundSend: vi.fn(),
  startSoundReceive: vi.fn(),
  startLightSend: vi.fn(),
  startLightReceive: vi.fn(),
  renderQrPlaceholder: vi.fn(),
  runLoopback: vi.fn(),
  runLightLoopback: vi.fn(),
};

export function resetEngineMock(): void {
  engineMock.primeAudio.mockReset();
  engineMock.playAudibleCheck
    .mockReset()
    .mockResolvedValue({ result: "completed" });
  engineMock.prepareText.mockReset().mockResolvedValue(preparedMessage);
  engineMock.prepareBytes.mockReset().mockResolvedValue(preparedMessage);
  engineMock.forget.mockReset();
  engineMock.compressImage
    .mockReset()
    .mockImplementation(async (file: File) => ({
      data: new Uint8Array(await file.arrayBuffer()),
      name: file.name,
      mime: file.type || "application/octet-stream",
      originalSize: file.size,
      size: file.size,
      compressed: false,
    }));
  engineMock.estimateSoundDuration.mockReset().mockImplementation((count: number) => count * 1.81);
  engineMock.estimateOpticalDuration
    .mockReset()
    .mockImplementation((count: number, fps: number) => count / fps);
  engineMock.startSoundSend.mockReset().mockImplementation(() => makeSoundController());
  engineMock.startSoundReceive.mockReset().mockImplementation(async () => makeReceiveController());
  engineMock.startLightSend.mockReset().mockImplementation(() => ({ stop: vi.fn() }));
  engineMock.startLightReceive.mockReset().mockImplementation(async () => makeReceiveController());
  engineMock.renderQrPlaceholder.mockReset().mockResolvedValue(undefined);
  engineMock.runLoopback.mockReset().mockResolvedValue(soundPassReport);
  engineMock.runLightLoopback.mockReset().mockResolvedValue(lightPassReport);
}

/** Capture the handlers passed to startSoundReceive / startLightReceive. */
export function captureReceiveHandlers(engine: typeof engineMock): {
  handlers: ReceiveHandlers | null;
} {
  const box: { handlers: ReceiveHandlers | null } = { handlers: null };
  engine.startSoundReceive.mockImplementation(async (handlers: ReceiveHandlers) => {
    box.handlers = handlers;
    return makeReceiveController();
  });
  engine.startLightReceive.mockImplementation(async (_video: HTMLVideoElement, handlers: ReceiveHandlers) => {
    box.handlers = handlers;
    return makeReceiveController();
  });
  return box;
}

export function installClipboardMock(overrides: Partial<{
  readText: ReturnType<typeof vi.fn>;
  writeText: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
}> = {}): {
  readText: ReturnType<typeof vi.fn>;
  writeText: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
} {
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
