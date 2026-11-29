import { PHY_BANDS, PacketReceiver, type BandId } from "../core/modem";

interface PushMessage {
  type: "push";
  samples: Float32Array;
}

interface ResetMessage {
  type: "reset";
}

type InboundMessage = PushMessage | ResetMessage;

interface WorkerScope {
  onmessage: ((event: MessageEvent<InboundMessage>) => void) | null;
  postMessage(message: unknown): void;
}

interface Stats {
  framesSeen: number;
  framesDecoded: number;
  framesFailed: number;
  bufferedSamples: number;
}

const scope = self as unknown as WorkerScope;

const BANDS = Object.keys(PHY_BANDS) as BandId[];
let receivers: PacketReceiver[] = [];
let lastStatsAt = 0;

function combinedStats(): Stats {
  const stats: Stats = { framesSeen: 0, framesDecoded: 0, framesFailed: 0, bufferedSamples: 0 };
  for (const receiver of receivers) {
    const s = receiver.stats;
    stats.framesSeen += s.framesSeen;
    stats.framesDecoded += s.framesDecoded;
    stats.framesFailed += s.framesFailed;
    stats.bufferedSamples = Math.max(stats.bufferedSamples, s.bufferedSamples);
  }
  return stats;
}

function publishStats(force = false): void {
  const now = Date.now();
  if (!force && now - lastStatsAt < 250) return;
  lastStatsAt = now;
  scope.postMessage({ type: "stats", stats: combinedStats() satisfies Stats });
}

function createReceivers(): void {
  // Listen on every band simultaneously: senders can pick either band with no
  // negotiation, and a mismatch can never produce a silent receiver.
  receivers = BANDS.map(
    (band) =>
      new PacketReceiver({
        band,
        onPacket: (payload: Uint8Array) => {
          // 1.3 KB payloads: a structured-clone copy is cheaper than the
          // bookkeeping needed to transfer a possibly-offset view.
          scope.postMessage({ type: "packet", payload });
        },
        onFrameError: (reason: string) => {
          scope.postMessage({ type: "frame-error", reason });
        },
      }),
  );
}

createReceivers();

scope.onmessage = (event: MessageEvent<InboundMessage>) => {
  const message = event.data;
  if (!message) return;
  if (message.type === "push" && message.samples instanceof Float32Array) {
    try {
      for (const receiver of receivers) receiver.push(message.samples);
      publishStats();
    } catch (error) {
      scope.postMessage({
        type: "error",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  if (message.type === "reset") {
    for (const receiver of receivers) receiver.reset();
    publishStats(true);
  }
};
