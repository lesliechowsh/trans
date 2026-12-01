import { clamp } from "../app/util";
import { applyBurstEnvelope, GGWAVE_INTERNAL_SAMPLE_RATE } from "../core/acoustic";

export interface SoundPlayerProgress {
  /** Frame index within the current cycle (0-based). */
  index: number;
  /** Completed cycles (0-based). */
  cycle: number;
  elapsedSec: number;
}

export interface SoundPlayerOptions {
  /** Infinite loop (for fountain droplets). Ignored when `repeats` is set. */
  loop?: boolean;
  /** Finite repeat count (e.g. 2 bursts for short clipboard transfers). Default 1 unless `loop` is true. */
  repeats?: number;
  /** Silence gap in seconds between finite repeats or loop frames. Default 0.3 s. */
  gapSec?: number;
  /** Sample rate of the PCM frames in `source`. Defaults to 48000 Hz. */
  sampleRate?: number;
  onProgress?: (progress: SoundPlayerProgress) => void;
  onEnded?: () => void;
  onError?: (error: Error) => void;
}

/**
 * A list of PCM frames, or a lazy provider.
 */
export type SoundFrameSource =
  | Float32Array[]
  | {
      total: number;
      durationSec: number;
      sampleRate?: number;
      frame: (index: number) => Float32Array;
    };

const LOOKAHEAD_SEC = 2;
const SCHEDULER_INTERVAL_MS = 150;
const PROGRESS_INTERVAL_MS = 120;
/**
 * Master output gain. Conditioned ultrasonic waveforms already have a strict
 * linear ceiling (<= 0.35), so unity master gain preserves exact calibrated levels
 * without extra scaling or speaker saturation.
 */
const MASTER_GAIN = 1.0;
/** Smooth 15 ms linear ramp-down when stopping playback so no speaker click occurs. */
const STOP_FADE_SEC = 0.015;

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/**
 * Lazily-created context shared by every playback. Priming it
 * synchronously inside a user gesture unlocks audio on Safari, even when the
 * actual playback starts after async preparation (file reading, compression).
 */
let sharedContext: AudioContext | null = null;

function ensureSharedContext(): AudioContext | null {
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  if (sharedContext && sharedContext.state !== "closed") return sharedContext;
  try {
    sharedContext = new Ctor({ sampleRate: 48_000, latencyHint: "interactive" });
  } catch {
    try {
      sharedContext = new Ctor({ latencyHint: "interactive" });
    } catch {
      sharedContext = null;
    }
  }
  return sharedContext;
}

/** Current shared playback sample rate (defaults to 48000 Hz before initialization). */
export function getPlaybackSampleRate(): number {
  const ctx = ensureSharedContext();
  return ctx ? Math.round(ctx.sampleRate) : GGWAVE_INTERNAL_SAMPLE_RATE;
}

/** Call synchronously from a click/paste handler before any `await`. */
export function primeAudio(): void {
  const ctx = ensureSharedContext();
  if (!ctx) return;
  setIosPlaybackSession();
  try {
    void ctx.resume().catch(() => undefined);
    // iOS requires an actual silent buffer start, not just resume(), to unlock.
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    /* ignore unlock failures */
  }
}

/** Ask iOS to treat Web Audio as media playback (not silenced by the Ring switch). */
function setIosPlaybackSession(): void {
  try {
    const session = (
      navigator as Navigator & { audioSession?: { type?: string } }
    ).audioSession;
    if (session) session.type = "playback";
  } catch {
    /* Safari-only; ignore elsewhere */
  }
}

/**
 * Generate a pure Hann-enveloped sine probe pulse at `frequencyHz` for the
 * interactive "Silent Floor Check" calibration slider (e.g. 17.5–20.0 kHz).
 * Never emits low-frequency beeps; click-free 30 ms fade-in/out.
 */
export function buildCalibrationPulse(
  frequencyHz: number,
  sampleRate: number,
  durationSec = 0.6,
  amplitude = 0.14,
): Float32Array {
  const safeSr = Math.max(44_100, Math.round(sampleRate));
  const clampedFreq = clamp(frequencyHz, 16_000, safeSr * 0.45);
  const clampedAmp = clamp(amplitude, 0.02, 0.25);
  const length = Math.max(1, Math.round(clamp(durationSec, 0.1, 2.0) * safeSr));
  const raw = new Float32Array(length);
  const step = (2 * Math.PI * clampedFreq) / safeSr;
  for (let i = 0; i < length; i++) {
    raw[i] = clampedAmp * Math.sin(step * i);
  }
  return applyBurstEnvelope(raw, safeSr, 30);
}

/**
 * Play a gentle click-free high-frequency calibration pulse so the user can
 * confirm their personal inaudible threshold (no audible 1 kHz beeps ever!).
 */
export async function playCalibrationPulse(
  frequencyHz: number,
  durationSec = 0.6,
): Promise<{ ok: boolean; reason?: string }> {
  const ctx = ensureSharedContext();
  if (!ctx) {
    return { ok: false, reason: "当前浏览器不支持 WebAudio。" };
  }

  setIosPlaybackSession();
  try {
    await ctx.resume();
    if (ctx.state !== "running") {
      return { ok: false, reason: `音频上下文未启动（${ctx.state}）。` };
    }

    const pulse = buildCalibrationPulse(frequencyHz, ctx.sampleRate, durationSec);
    const buffer = ctx.createBuffer(1, pulse.length, ctx.sampleRate);
    buffer.getChannelData(0).set(pulse);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    return await new Promise<{ ok: boolean; reason?: string }>((resolve) => {
      let settled = false;
      const finish = (res: { ok: boolean; reason?: string }) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        try {
          source.disconnect();
        } catch {
          /* ignore */
        }
        resolve(res);
      };
      const timer = globalThis.setTimeout(
        () => finish({ ok: false, reason: "校准脉冲播放超时。" }),
        Math.round(durationSec * 1000) + 1500,
      );
      source.onended = () => finish({ ok: true });
      try {
        source.start();
      } catch (error) {
        finish({ ok: false, reason: error instanceof Error ? error.message : String(error) });
      }
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Plays conditioned ultrasonic mono PCM frames through WebAudio with zero
 * clicks, supporting both finite multi-repeat bursts and continuous fountain
 * loops, with a smooth 15 ms gain ramp-down on abort/stop.
 */
export class SoundPlayer {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private source: SoundFrameSource | null = null;
  private options: SoundPlayerOptions = {};
  private total = 0;
  private maxCycles = 1;
  private gapSec = 0.3;
  private frameSampleRate = GGWAVE_INTERNAL_SAMPLE_RATE;
  private scheduledIndex = 0;
  private scheduledCycle = 0;
  private nextStartTime = 0;
  private startAt = 0;
  private frameDuration = 0;
  private loop = false;
  private running = false;
  private pausedFlag = false;
  private completed = false;
  private scheduler: number | null = null;
  private progressTimer: number | null = null;
  private lastProgressIndex = -1;
  private lastProgressCycle = -1;

  get paused(): boolean {
    return this.pausedFlag;
  }

  get playing(): boolean {
    return this.running && !this.pausedFlag;
  }

  play(source: SoundFrameSource, options: SoundPlayerOptions = {}): void {
    this.shutdown(false);

    this.source = source;
    this.options = options;
    this.total = Array.isArray(source) ? source.length : source.total;
    this.loop = options.repeats !== undefined ? false : (options.loop ?? false);
    this.maxCycles = this.loop ? Infinity : Math.max(1, Math.round(options.repeats ?? 1));
    this.gapSec = Math.max(0, options.gapSec ?? 0.3);
    this.frameSampleRate =
      options.sampleRate ??
      (!Array.isArray(source) && source.sampleRate ? source.sampleRate : GGWAVE_INTERNAL_SAMPLE_RATE);
    this.completed = false;
    this.pausedFlag = false;
    this.scheduledIndex = 0;
    this.scheduledCycle = 0;
    this.frameDuration = Array.isArray(source) ? 0 : source.durationSec;
    this.lastProgressIndex = -1;
    this.lastProgressCycle = -1;

    if (this.total <= 0) {
      options.onEnded?.();
      return;
    }

    const ctx = ensureSharedContext();
    if (!ctx) {
      options.onError?.(new Error("当前浏览器不支持 WebAudio，无法播放声音。"));
      return;
    }

    setIosPlaybackSession();
    this.ctx = ctx;
    const master = ctx.createGain();
    master.gain.setValueAtTime(MASTER_GAIN, ctx.currentTime);
    master.connect(ctx.destination);
    this.master = master;

    this.startAt = ctx.currentTime + 0.08;
    this.nextStartTime = this.startAt;
    this.running = true;

    ctx.onstatechange = () => {
      if (!this.running || this.pausedFlag) return;
      const state = ctx.state as string;
      if (state === "running") return;
      const message =
        state === "interrupted"
          ? "系统中断了音频输出（通话/锁屏），发送已停止。"
          : `音频输出被暂停（${state}），发送已停止。请重新发送。`;
      this.shutdown(true);
      this.options.onError?.(new Error(message));
    };

    void ctx.resume().catch(() => {
      /* Safari may resolve this later; scheduling still works. */
    });

    this.scheduler = window.setInterval(() => this.pump(), SCHEDULER_INTERVAL_MS);
    this.progressTimer = window.setInterval(() => {
      this.reportProgress();
      this.checkEnded();
    }, PROGRESS_INTERVAL_MS);

    this.pump();
  }

  pause(): void {
    if (!this.ctx || !this.running || this.pausedFlag) return;
    this.pausedFlag = true;
    void this.ctx.suspend().catch(() => {
      /* ignore */
    });
  }

  resume(): void {
    if (!this.ctx || !this.running || !this.pausedFlag) return;
    this.pausedFlag = false;
    void this.ctx.resume().catch(() => {
      /* ignore */
    });
  }

  stop(): void {
    this.shutdown(true);
  }

  private pump(): void {
    const ctx = this.ctx;
    const master = this.master;
    const source = this.source;
    if (!ctx || !master || !source || !this.running || this.pausedFlag) return;

    const horizon = ctx.currentTime + LOOKAHEAD_SEC;
    try {
      let guard = 0;
      while (this.nextStartTime < horizon && guard < 12) {
        guard += 1;
        if (this.scheduledCycle >= this.maxCycles) {
          break;
        }

        const frame = Array.isArray(source)
          ? source[this.scheduledIndex]
          : source.frame(this.scheduledIndex);
        if (!frame || frame.length === 0) {
          throw new Error("收到空的音频帧，已停止播放。");
        }

        const buffer = ctx.createBuffer(1, frame.length, this.frameSampleRate);
        buffer.getChannelData(0).set(frame);
        if (!this.frameDuration) this.frameDuration = buffer.duration;

        const node = ctx.createBufferSource();
        node.buffer = buffer;
        node.connect(master);
        node.onended = () => {
          this.sources.delete(node);
        };
        node.start(this.nextStartTime);
        this.sources.add(node);

        this.nextStartTime += buffer.duration + this.gapSec;
        this.scheduledIndex += 1;
        if (this.scheduledIndex >= this.total) {
          this.scheduledIndex = 0;
          this.scheduledCycle += 1;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.shutdown(true);
      this.options.onError?.(new Error(message));
    }
  }

  private reportProgress(): void {
    const ctx = this.ctx;
    if (!ctx || this.total <= 0) return;
    const elapsed = clamp(ctx.currentTime - this.startAt, 0, Number.MAX_SAFE_INTEGER);
    const frameDuration =
      this.frameDuration || (this.source && !Array.isArray(this.source) ? this.source.durationSec : 0);
    if (!frameDuration) return;

    const stepSec = frameDuration + this.gapSec;
    const cycleDuration = stepSec * this.total;
    const cycle = Math.max(0, Math.floor(elapsed / cycleDuration));
    const index = clamp(Math.floor((elapsed % cycleDuration) / stepSec), 0, this.total - 1);

    if (index !== this.lastProgressIndex || cycle !== this.lastProgressCycle) {
      this.lastProgressIndex = index;
      this.lastProgressCycle = cycle;
      this.options.onProgress?.({ index, cycle, elapsedSec: elapsed });
    }
  }

  private checkEnded(): void {
    const ctx = this.ctx;
    if (!ctx || !this.running || this.loop || this.completed) return;
    if (
      this.scheduledCycle >= this.maxCycles &&
      ctx.currentTime >= this.nextStartTime - this.gapSec - 0.02
    ) {
      this.completed = true;
      this.shutdown(false);
      this.options.onEnded?.();
    }
  }

  private shutdown(fade: boolean): void {
    if (this.scheduler !== null) {
      window.clearInterval(this.scheduler);
      this.scheduler = null;
    }
    if (this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
    this.running = false;

    const ctx = this.ctx;
    const master = this.master;
    const sources = [...this.sources];
    this.sources.clear();
    this.ctx = null;
    this.master = null;
    this.source = null;

    if (!ctx) return;
    ctx.onstatechange = null;

    const now = ctx.currentTime;
    if (fade && master) {
      try {
        master.gain.cancelScheduledValues(now);
        master.gain.setValueAtTime(master.gain.value, now);
        master.gain.linearRampToValueAtTime(0, now + STOP_FADE_SEC);
      } catch {
        /* ignore */
      }
    }
    for (const node of sources) {
      try {
        node.stop(fade ? now + STOP_FADE_SEC + 0.005 : undefined);
      } catch {
        /* already stopped */
      }
    }
    if (master) {
      const release = () => {
        try {
          master.disconnect();
        } catch {
          /* ignore */
        }
      };
      if (fade) window.setTimeout(release, 60);
      else release();
    }
  }
}
