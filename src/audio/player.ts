import { clamp } from "../app/util";
import { buildCheckTone } from "./tone";

export interface SoundPlayerProgress {
  /** Frame index within the current cycle (0-based). */
  index: number;
  /** Completed cycles (0-based). */
  cycle: number;
  elapsedSec: number;
}

export interface SoundPlayerOptions {
  loop?: boolean;
  onProgress?: (progress: SoundPlayerProgress) => void;
  onEnded?: () => void;
  onError?: (error: Error) => void;
}

/**
 * A list of PCM frames, or a lazy provider. The lazy form keeps memory flat
 * for multi-megabyte messages: frames are modulated only a couple of seconds
 * before they are needed instead of all at once.
 */
export type SoundFrameSource =
  | Float32Array[]
  | {
      total: number;
      durationSec: number;
      frame: (index: number) => Float32Array;
    };

const LOOKAHEAD_SEC = 2;
const SCHEDULER_INTERVAL_MS = 150;
const PROGRESS_INTERVAL_MS = 120;
// Leave generous headroom. The waveform is peak-normalised to 0.95, so a 0.9
// master gain drives speakers near full scale; that both makes the high band
// painfully audible to sensitive ears and produces intermodulation distortion
// (audible difference tones) in small speakers. 0.5 is still loud at close
// range and is the level used by the audible-output preflight.
const MASTER_GAIN = 0.5;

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
    // Some older Safari versions reject an explicit sampleRate. Frames are
    // still resampled by WebAudio with their duration preserved.
    try {
      sharedContext = new Ctor({ latencyHint: "interactive" });
    } catch {
      sharedContext = null;
    }
  }
  return sharedContext;
}

/** Call synchronously from a click/paste handler before any `await`. */
export function primeAudio(): void {
  const ctx = ensureSharedContext();
  if (!ctx) return;
  setIosPlaybackSession();
  try {
    void ctx.resume().catch(() => undefined);
    // iOS requires an actual buffer start, not just resume(), to unlock.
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

export type AudibleCheckResult = "completed" | "blocked" | "unsupported" | "error";

export interface AudibleCheckOutcome {
  result: AudibleCheckResult;
  reason?: string;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

/**
 * Play the audible preflight tone through the same shared AudioContext used by
 * the data player. "completed" means the tone finished rendering — it does NOT
 * mean the user heard it, and it says nothing about the 16–19 kHz data band.
 * The caller must ask the user for confirmation.
 */
export async function playAudibleCheck(): Promise<AudibleCheckOutcome> {
  const ctx = ensureSharedContext();
  if (!ctx) {
    return { result: "unsupported", reason: "当前浏览器不支持 WebAudio。" };
  }

  setIosPlaybackSession();
  try {
    await ctx.resume();
    // Safari can resolve resume() before the graph actually runs.
    await wait(250);
    if (ctx.state !== "running") {
      return {
        result: "blocked",
        reason: `音频上下文状态为 ${ctx.state}，浏览器可能拦截了播放。`,
      };
    }

    const tone = buildCheckTone(ctx.sampleRate);
    const buffer = ctx.createBuffer(1, tone.length, ctx.sampleRate);
    buffer.getChannelData(0).set(tone);

    const gain = ctx.createGain();
    gain.gain.value = 0.7;
    gain.connect(ctx.destination);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);

    return await new Promise<AudibleCheckOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: AudibleCheckOutcome) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        try {
          source.disconnect();
        } catch {
          /* already gone */
        }
        try {
          gain.disconnect();
        } catch {
          /* already gone */
        }
        resolve(outcome);
      };
      const timer = globalThis.setTimeout(() => {
        finish({ result: "error", reason: "提示音播放超时。" });
      }, 3000);
      source.onended = () => finish({ result: "completed" });
      try {
        source.start();
      } catch (error) {
        finish({
          result: "error",
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    });
  } catch (error) {
    return {
      result: "error",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Plays a sequence of 48 kHz mono PCM frames through WebAudio without clicks,
 * using a shared context primed synchronously by a user gesture.
 */
export class SoundPlayer {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private source: SoundFrameSource | null = null;
  private options: SoundPlayerOptions = {};
  private total = 0;
  private nextIndex = 0;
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
    this.loop = options.loop ?? false;
    this.completed = false;
    this.pausedFlag = false;
    this.nextIndex = 0;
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

    this.ctx = ctx;
    const master = ctx.createGain();
    master.gain.value = MASTER_GAIN;
    master.connect(ctx.destination);
    this.master = master;

    this.startAt = ctx.currentTime + 0.12;
    this.nextStartTime = this.startAt;
    this.running = true;

    // A phone call, screen lock or route change can suspend the context after
    // playback began. Never keep reporting progress while producing silence.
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

    // Resume is allowed inside the originating user gesture.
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
      // Cap the burst so a very short lookahead window can't spawn thousands
      // of nodes in a single tick.
      let guard = 0;
      while (this.nextStartTime < horizon && guard < 12) {
        guard += 1;
        if (this.nextIndex >= this.total) {
          if (this.loop) {
            this.nextIndex = 0;
          } else {
            break;
          }
        }

        const frame = Array.isArray(source)
          ? source[this.nextIndex]
          : source.frame(this.nextIndex);
        if (!frame || frame.length === 0) {
          throw new Error("收到空的音频帧，已停止播放。");
        }

        const buffer = ctx.createBuffer(1, frame.length, 48_000);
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

        this.nextStartTime += buffer.duration;
        this.nextIndex += 1;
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

    const cycleDuration = frameDuration * this.total;
    const cycle = Math.max(0, Math.floor(elapsed / cycleDuration));
    const index = clamp(Math.floor((elapsed % cycleDuration) / frameDuration), 0, this.total - 1);

    if (index !== this.lastProgressIndex || cycle !== this.lastProgressCycle) {
      this.lastProgressIndex = index;
      this.lastProgressCycle = cycle;
      this.options.onProgress?.({ index, cycle, elapsedSec: elapsed });
    }
  }

  private checkEnded(): void {
    const ctx = this.ctx;
    if (!ctx || !this.running || this.loop || this.completed) return;
    if (this.nextIndex >= this.total && ctx.currentTime >= this.nextStartTime - 0.02) {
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
    if (fade && master) {
      try {
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setTargetAtTime(0, ctx.currentTime, 0.012);
      } catch {
        /* ignore */
      }
    }
    for (const node of sources) {
      try {
        node.stop(fade ? ctx.currentTime + 0.06 : undefined);
      } catch {
        /* already stopped */
      }
    }
    if (master) {
      // The AudioContext is shared and primed by a user gesture; keep it
      // alive, otherwise the next send would have to create a new one after
      // async preparation and could be blocked by autoplay policies.
      const release = () => {
        try {
          master.disconnect();
        } catch {
          /* ignore */
        }
      };
      if (fade) window.setTimeout(release, 160);
      else release();
    }
  }
}
