import type { ReceiveHealth } from "./types";

export interface ReceiveHealthInput {
  listening: boolean;
  starting: boolean;
  error: string | null;
  hidden: boolean;
  level: number;
  /** Last audio block from the worklet (proves the capture graph is alive). */
  lastAudioAt: number;
  /** Last block with meaningful energy. */
  lastLoudAt: number;
  /** Last chirp acquisition. */
  lastFrameAt: number;
  /** Last successfully decoded packet / complete message. */
  lastPacketAt: number;
  framesSeen: number;
  framesDecoded: number;
}

function age(now: number, at: number): number | null {
  return at > 0 ? Math.max(0, now - at) : null;
}

const NO_AUDIO_MS = 2_500;
const SILENT_MS = 5_000;
const SIGNAL_NO_FRAME_MS = 6_000;
const DECODE_FAILING_MS = 8_000;
const RECEIVING_MS = 4_000;

/**
 * Turn raw capture telemetry into an honest status. "listening" only means the
 * microphone graph is producing blocks; it is not proof that data is arriving.
 */
export function deriveReceiveHealth(input: ReceiveHealthInput, now = Date.now()): ReceiveHealth {
  const lastAudioAgeMs = age(now, input.lastAudioAt);
  const lastFrameAgeMs = age(now, input.lastFrameAt);
  const lastPacketAgeMs = age(now, input.lastPacketAt);

  let state: ReceiveHealth["state"];
  if (input.error) {
    state = "error";
  } else if (!input.listening) {
    state = input.starting ? "starting" : "off";
  } else if (input.hidden) {
    state = "background";
  } else if (lastAudioAgeMs === null || lastAudioAgeMs > NO_AUDIO_MS) {
    // No worklet blocks at all: the capture graph is dead, not merely quiet.
    state = "no-audio";
  } else if (lastPacketAgeMs !== null && lastPacketAgeMs < RECEIVING_MS) {
    state = "receiving";
  } else if (input.framesSeen > 0 && input.framesDecoded === 0) {
    // Chirps are being acquired but no packet survives FEC.
    state =
      lastFrameAgeMs !== null && lastFrameAgeMs < DECODE_FAILING_MS
        ? "decode-failing"
        : "signal-no-frame";
  } else if (
    input.level >= 0.02 &&
    (lastFrameAgeMs === null || lastFrameAgeMs > SIGNAL_NO_FRAME_MS)
  ) {
    state = "signal-no-frame";
  } else if (
    input.level < 0.01 &&
    lastAudioAgeMs !== null &&
    (age(now, input.lastLoudAt) === null || (age(now, input.lastLoudAt) ?? 0) > SILENT_MS)
  ) {
    state = "silent";
  } else {
    state = "listening";
  }

  return { state, lastAudioAgeMs, lastFrameAgeMs, lastPacketAgeMs };
}

export function receiveHealthLabel(health: ReceiveHealth): string {
  switch (health.state) {
    case "off":
      return "未在聆听";
    case "starting":
      return "正在启动麦克风…";
    case "error":
      return "接收出错";
    case "background":
      return "页面在后台 · 接收可能暂停";
    case "no-audio":
      return "麦克风已开启 · 未收到音频数据";
    case "silent":
      return "输入电平很低 · 环境安静或麦克风被静音";
    case "signal-no-frame":
      return "检测到声音 · 未识别到数据帧";
    case "decode-failing":
      return "检测到数据帧 · 解码失败";
    case "receiving":
      return "正在接收数据";
    case "listening":
      return "麦克风输入正常 · 等待数据帧";
  }
}
