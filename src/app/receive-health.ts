import type { ReceiveHealth } from "./types";

export interface ReceiveHealthInput {
  listening: boolean;
  starting: boolean;
  error: string | null;
  hidden: boolean;
  level: number;
  lastAudioAt: number;
  lastLoudAt: number;
  lastFrameAt: number;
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
 * Turn raw capture telemetry into a clear, plain-language status.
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
    state = "no-audio";
  } else if (lastPacketAgeMs !== null && lastPacketAgeMs < RECEIVING_MS) {
    state = "receiving";
  } else if (input.framesSeen > 0 && input.framesDecoded === 0) {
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
      return "未开启";
    case "starting":
      return "正在启动麦克风…";
    case "error":
      return "接收出错";
    case "background":
      return "页面在后台，声音接收可能暂停";
    case "no-audio":
      return "未检测到麦克风输入";
    case "silent":
      return "环境较安静或麦克风被静音";
    case "signal-no-frame":
      return "正在静音等待接收…";
    case "decode-failing":
      return "正在尝试识别，请稍微靠近…";
    case "receiving":
      return "正在接收…";
    case "listening":
      return "正在静音等待接收…";
  }
}
