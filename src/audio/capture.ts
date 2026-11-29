import { clamp } from "../app/util";

export interface MicCaptureOptions {
  onSamples: (samples: Float32Array) => void;
  onLevel?: (level: number) => void;
  onError?: (error: Error) => void;
  /** Defaults to the public worklet processed by Vite. */
  workletUrl?: string;
}

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/** RMS to a 0..1 meter value with a speech-friendly gain. */
export function levelFromSamples(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i]!;
    sum += value * value;
  }
  const rms = Math.sqrt(sum / samples.length);
  return clamp(rms * 7, 0, 1);
}

/**
 * Captures 48 kHz mono PCM from the microphone via an AudioWorklet.
 * Echo cancellation, noise suppression and AGC are disabled so the modem
 * sees the raw acoustic waveform.
 */
export class MicCapture {
  private options: MicCaptureOptions;
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private sinkGain: GainNode | null = null;
  private running = false;

  constructor(options: MicCaptureOptions) {
    this.options = options;
  }

  get active(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前浏览器不支持麦克风采集，请使用最新版 Chrome / Edge / Safari。");
    }

    const Ctor = getAudioContextCtor();
    if (!Ctor) {
      throw new Error("当前浏览器不支持 WebAudio，无法接收声音。");
    }

    // If this device previously played a sound transfer we set the iOS audio
    // session to "playback". Capture needs recording as well, or the mic can
    // stay silent while the UI believes it is listening.
    try {
      const session = (navigator as Navigator & { audioSession?: { type?: string } })
        .audioSession;
      if (session) session.type = "play-and-record";
    } catch {
      /* Safari-only; ignore elsewhere */
    }

    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let gotFirstBlock: (() => void) | null = null;
    const firstBlock = new Promise<void>((resolve) => {
      gotFirstBlock = resolve;
    });

    try {
      // Create the context synchronously inside the click handler, before the
      // permission prompt / async work, so Safari treats it as
      // gesture-initiated and does not leave capture silently suspended.
      ctx = new Ctor({ sampleRate: 48_000, latencyHint: "interactive" });
      if (Math.round(ctx.sampleRate) !== 48_000) {
        throw new Error(
          `当前设备的音频采样率为 ${Math.round(ctx.sampleRate)} Hz，而声音传输需要 48000 Hz。` +
            "该设备暂不支持声音接收，请改用光码传输。",
        );
      }

      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
          sampleRate: { ideal: 48_000 },
        },
        video: false,
      });

      await ctx.audioWorklet.addModule(this.options.workletUrl ?? "/pcm-tap.worklet.js");

      const sourceNode = ctx.createMediaStreamSource(stream);
      const workletNode = new AudioWorkletNode(ctx, "pcm-tap", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
      });
      // A muted sink keeps the processing graph alive in every browser.
      const sinkGain = ctx.createGain();
      sinkGain.gain.value = 0;
      sourceNode.connect(workletNode);
      workletNode.connect(sinkGain);
      sinkGain.connect(ctx.destination);

      workletNode.port.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (!(data instanceof Float32Array)) return;
        gotFirstBlock?.();
        try {
          this.options.onSamples(data);
          this.options.onLevel?.(levelFromSamples(data));
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      };
      workletNode.port.onmessageerror = () => {
        this.options.onError?.(new Error("音频采集线程通信失败。"));
      };

      await ctx.resume().catch(() => undefined);
      // resume() can resolve while the context is still suspended (some
      // Safari/iOS states). Reporting "listening" in that state is the silent
      // failure we must never repeat.
      if (ctx.state !== "running") {
        throw new Error(
          `麦克风音频上下文未能启动（${ctx.state}）。请点一下页面后重试，并检查系统是否允许浏览器使用麦克风。`,
        );
      }

      // Do not report a healthy receiver until PCM is actually flowing.
      const gotAudio = await Promise.race([
        firstBlock.then(() => true),
        new Promise<boolean>((resolve) => globalThis.setTimeout(() => resolve(false), 2_000)),
      ]);
      if (!gotAudio) {
        throw new Error(
          "麦克风已授权，但 2 秒内没有收到音频数据。请检查输入设备、蓝牙/免提路由，或重新开启接收。",
        );
      }

      this.stream = stream;
      this.ctx = ctx;
      this.sourceNode = sourceNode;
      this.workletNode = workletNode;
      this.sinkGain = sinkGain;
      this.running = true;
    } catch (error) {
      if (this.workletNode) this.workletNode.port.onmessage = null;
      try {
        this.workletNode?.disconnect();
      } catch {
        /* ignore */
      }
      try {
        this.sourceNode?.disconnect();
      } catch {
        /* ignore */
      }
      try {
        this.sinkGain?.disconnect();
      } catch {
        /* ignore */
      }
      await ctx?.close().catch(() => undefined);
      stream?.getTracks().forEach((track) => track.stop());
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.port.onmessageerror = null;
    }
    try {
      this.workletNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.sourceNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.sinkGain?.disconnect();
    } catch {
      /* ignore */
    }
    this.workletNode = null;
    this.sourceNode = null;
    this.sinkGain = null;

    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;

    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) {
      await ctx.close().catch(() => undefined);
    }
  }
}
