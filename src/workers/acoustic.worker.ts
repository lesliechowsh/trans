import {
  UltrasonicReceiver,
  UltrasonicTransmitter,
  type AcousticFrameInput,
  type DecodedAcousticFrame,
} from "../core/acoustic";
import type { AcousticProfileId } from "../core/protocol/types";

export type AcousticWorkerRequest =
  | {
      readonly type: "init-rx";
      readonly sampleRate: number;
      readonly profiles?: readonly AcousticProfileId[];
      readonly frameSizes?: readonly number[];
    }
  | {
      readonly type: "feed-pcm";
      readonly samples: Float32Array;
    }
  | {
      readonly type: "flush-rx";
    }
  | {
      readonly type: "dispose-rx";
    }
  | {
      readonly type: "encode-frame";
      readonly requestId: number;
      readonly sampleRate: number;
      readonly profile: AcousticProfileId;
      readonly volume?: number;
      readonly input: AcousticFrameInput;
      readonly repeats?: number;
      readonly gapSec?: number;
    };

export type AcousticWorkerResponse =
  | {
      readonly type: "rx-ready";
      readonly sampleRate: number;
      readonly activeSlots: number;
    }
  | {
      readonly type: "rx-frame";
      readonly frame: DecodedAcousticFrame;
    }
  | {
      readonly type: "rx-flushed";
      readonly count: number;
    }
  | {
      readonly type: "encode-result";
      readonly requestId: number;
      readonly pcm: Float32Array;
      readonly sampleRate: number;
    }
  | {
      readonly type: "error";
      readonly requestId?: number;
      readonly message: string;
    };

interface WorkerGlobalScopeLike {
  onmessage: ((event: MessageEvent<AcousticWorkerRequest>) => void) | null;
  postMessage(message: AcousticWorkerResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerGlobalScopeLike;

let receiver: UltrasonicReceiver | null = null;
let txCache: { sampleRate: number; instance: UltrasonicTransmitter } | null = null;

function post(message: AcousticWorkerResponse, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    scope.postMessage(message, transfer);
  } else {
    scope.postMessage(message);
  }
}

async function getTransmitter(sampleRate: number): Promise<UltrasonicTransmitter> {
  if (txCache && txCache.sampleRate === sampleRate) {
    return txCache.instance;
  }
  const instance = await UltrasonicTransmitter.create({ sampleRate });
  txCache = { sampleRate, instance };
  return instance;
}

function emitFrames(frames: readonly DecodedAcousticFrame[]): void {
  for (const frame of frames) {
    if (frame.kind === "ack") {
      post({
        type: "rx-frame",
        frame: {
          kind: "ack",
          frameBytes: frame.frameBytes,
          ackTag: frame.ackTag,
        },
      });
      continue;
    }
    const copy = frame.payload.slice();
    let outFrame: DecodedAcousticFrame;
    switch (frame.kind) {
      case "single":
        outFrame = {
          kind: "single",
          frameBytes: frame.frameBytes,
          flags: frame.flags,
          payload: copy,
        };
        break;
      case "fountain":
        outFrame = {
          kind: "fountain",
          frameBytes: frame.frameBytes,
          payload: copy,
        };
        break;
      case "compact-text":
        outFrame = {
          kind: "compact-text",
          frameBytes: frame.frameBytes,
          compressed: frame.compressed,
          payload: copy,
        };
        break;
      case "chunk":
        outFrame = {
          kind: "chunk",
          frameBytes: frame.frameBytes,
          payload: copy,
        };
        break;
    }
    post({ type: "rx-frame", frame: outFrame }, [copy.buffer]);
  }
}

async function handleMessage(msg: AcousticWorkerRequest): Promise<void> {
  switch (msg.type) {
    case "init-rx": {
      receiver?.dispose();
      receiver = null;
      receiver = await UltrasonicReceiver.create({
        sampleRate: msg.sampleRate,
        profiles: msg.profiles,
        frameSizes: msg.frameSizes,
      });
      post({
        type: "rx-ready",
        sampleRate: receiver.sampleRate,
        activeSlots: receiver.activeSlotCount,
      });
      return;
    }

    case "feed-pcm": {
      if (!receiver) return;
      const frames = receiver.feed(msg.samples);
      emitFrames(frames);
      return;
    }

    case "flush-rx": {
      if (!receiver) {
        post({ type: "rx-flushed", count: 0 });
        return;
      }
      const frames = receiver.flush();
      emitFrames(frames);
      post({ type: "rx-flushed", count: frames.length });
      return;
    }

    case "dispose-rx": {
      receiver?.dispose();
      receiver = null;
      return;
    }

    case "encode-frame": {
      const tx = await getTransmitter(msg.sampleRate);
      const repeats = msg.repeats ?? 1;
      const pcm =
        repeats > 1
          ? tx.encodeBurst(msg.input, repeats, msg.gapSec ?? 0.3, {
              profile: msg.profile,
              volume: msg.volume,
            })
          : tx.encodeFrame(msg.input, {
              profile: msg.profile,
              volume: msg.volume,
            });
      post(
        {
          type: "encode-result",
          requestId: msg.requestId,
          pcm,
          sampleRate: tx.sampleRate,
        },
        [pcm.buffer],
      );
      return;
    }
  }
}

scope.onmessage = (event: MessageEvent<AcousticWorkerRequest>) => {
  const msg = event.data;
  void handleMessage(msg).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const requestId = msg.type === "encode-frame" ? msg.requestId : undefined;
    post({ type: "error", requestId, message });
  });
};
