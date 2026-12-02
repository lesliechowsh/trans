import { clamp } from "../app/util";
import {
  MIN_SUPPORTED_SAMPLE_RATE,
  MAX_SUPPORTED_SAMPLE_RATE,
} from "../core/acoustic";
import {
  analyzeUltrasonicSpectrum,
  type UltrasonicSpectrumSnapshot,
} from "./spectrum";

export interface MicCaptureOptions {
  onSamples: (samples: Float32Array, sampleRate: number) => void;
  onLevel?: (level: number) => void;
  onSpectrum?: (snapshot: UltrasonicSpectrumSnapshot) => void;
  onError?: (error: Error) => void;
  /** Defaults to the public worklet processed by Vite. */
  workletUrl?: string;
  /** Interval in ms for optional spectrum snapshots (default 120 ms when `onSpectrum` is set). */
  spectrumIntervalMs?: number;
}

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

/** Extended MediaTrackConstraints with non-standard `voiceIsolation` supported on Chromium/Safari. */
interface UltrasonicAudioTrackConstraints extends MediaTrackConstraints {
  voiceIsolation?: boolean;
}

const ANALYSER_FFT_SIZE = 4096;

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
 * Captures 44.1–96 kHz (ideally 48 kHz) mono PCM from the microphone via an
 * AudioWorklet (`pcm-tap.worklet.js`, 4096-sample blocks) and attaches a
 * 4096-pt AnalyserNode for live 18–22 kHz ultrasonic spectrum / SNR telemetry.
 * Echo cancellation, noise suppression, AGC and voice isolation are disabled so
 * the ultrasonic modem sees the raw high-frequency waveform.
 */
export class MicCapture {
  private options: MicCaptureOptions;
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private sinkGain: GainNode | null = null;
  private spectrumTimer: number | null = null;
  private freqBuffer: Float32Array<ArrayBuffer> | null = null;
  private running = false;

  constructor(options: MicCaptureOptions) {
    this.options = options;
  }

  get active(): boolean {
    return this.running;
  }

  get sampleRate(): number {
    return this.ctx ? Math.round(this.ctx.sampleRate) : 0;
  }

  get analyser(): AnalyserNode | null {
    return this.analyserNode;
  }

  /** Capture an on-demand ultrasonic spectrum snapshot from the live AnalyserNode. */
  getSpectrumSnapshot(): UltrasonicSpectrumSnapshot | null {
    if (!this.analyserNode || !this.ctx || !this.freqBuffer) return null;
    this.analyserNode.getFloatFrequencyData(this.freqBuffer);
    return analyzeUltrasonicSpectrum(this.freqBuffer, this.ctx.sampleRate);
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
    let sourceNode: MediaStreamAudioSourceNode | null = null;
    let analyserNode: AnalyserNode | null = null;
    let workletNode: AudioWorkletNode | null = null;
    let sinkGain: GainNode | null = null;
    let gotFirstBlock: (() => void) | null = null;
    const firstBlock = new Promise<void>((resolve) => {
      gotFirstBlock = resolve;
    });

    try {
      // Create the context synchronously inside the click handler, before the
      // permission prompt / async work, so Safari treats it as gesture-initiated.
      // Prefer 48 kHz, gracefully falling back to native hardware rate (e.g. 44.1 kHz).
      try {
        ctx = new Ctor({ sampleRate: 48_000, latencyHint: "interactive" });
      } catch {
        ctx = new Ctor({ latencyHint: "interactive" });
      }

      const actualSampleRate = Math.round(ctx.sampleRate);
      if (
        actualSampleRate < MIN_SUPPORTED_SAMPLE_RATE ||
        actualSampleRate > MAX_SUPPORTED_SAMPLE_RATE
      ) {
        throw new Error(
          `当前设备的音频采样率为 ${actualSampleRate} Hz，超声波接收需要 44.1–96 kHz。` +
            "请改用光码传输。",
        );
      }

      const audioConstraints: UltrasonicAudioTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        voiceIsolation: false,
        channelCount: 1,
        sampleRate: { ideal: 48_000 },
      };

      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false,
      });

      const defaultWorkletUrl = `${import.meta.env?.BASE_URL ?? "/"}pcm-tap.worklet.js`;
      await ctx.audioWorklet.addModule(this.options.workletUrl ?? defaultWorkletUrl);

      sourceNode = ctx.createMediaStreamSource(stream);
      analyserNode = ctx.createAnalyser();
      analyserNode.fftSize = ANALYSER_FFT_SIZE;
      analyserNode.smoothingTimeConstant = 0.2;

      workletNode = new AudioWorkletNode(ctx, "pcm-tap", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
      });

      // A muted sink keeps the processing graph alive in every browser.
      sinkGain = ctx.createGain();
      sinkGain.gain.value = 0;

      sourceNode.connect(analyserNode);
      sourceNode.connect(workletNode);
      workletNode.connect(sinkGain);
      sinkGain.connect(ctx.destination);

      workletNode.port.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data;
        if (!(data instanceof Float32Array)) return;
        gotFirstBlock?.();
        try {
          this.options.onSamples(data, actualSampleRate);
          this.options.onLevel?.(levelFromSamples(data));
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      };
      workletNode.port.onmessageerror = () => {
        this.options.onError?.(new Error("音频采集线程通信失败。"));
      };

      await ctx.resume().catch(() => undefined);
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
      this.analyserNode = analyserNode;
      this.workletNode = workletNode;
      this.sinkGain = sinkGain;
      this.freqBuffer = new Float32Array(new ArrayBuffer(analyserNode.frequencyBinCount * 4));
      this.running = true;

      if (this.options.onSpectrum) {
        const intervalMs = Math.max(50, this.options.spectrumIntervalMs ?? 120);
        this.spectrumTimer = window.setInterval(() => {
          const snap = this.getSpectrumSnapshot();
          if (snap) this.options.onSpectrum?.(snap);
        }, intervalMs);
      }
    } catch (error) {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.port.onmessageerror = null;
      }
      try {
        workletNode?.disconnect();
      } catch {
        /* ignore */
      }
      try {
        analyserNode?.disconnect();
      } catch {
        /* ignore */
      }
      try {
        sourceNode?.disconnect();
      } catch {
        /* ignore */
      }
      try {
        sinkGain?.disconnect();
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
    if (this.spectrumTimer !== null) {
      window.clearInterval(this.spectrumTimer);
      this.spectrumTimer = null;
    }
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
      this.analyserNode?.disconnect();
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
    this.analyserNode = null;
    this.sourceNode = null;
    this.sinkGain = null;
    this.freqBuffer = null;

    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;

    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) {
      await ctx.close().catch(() => undefined);
    }
  }
}
