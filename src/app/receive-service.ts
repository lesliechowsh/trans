/**
 * Always-on sound receiver.
 *
 * The receive session lives outside React so switching tabs (or opening the
 * send/light panels) does not stop the microphone. The UI observes it through
 * the store; `ReceivePanel` and the header banner start/stop it.
 */
import * as engine from "./engine";
import { deriveReceiveHealth } from "./receive-health";
import { useAppStore } from "./store";
import type { ReceiveController } from "./types";
import { formatMicError } from "./util";
import { acceptComplete, acceptManifest, acceptProgress } from "./useIncoming";

const AUTO_RECEIVE_KEY = "sonicdrop.autoReceive";

let controller: ReceiveController | null = null;
let pending: Promise<void> | null = null;
let abort: AbortController | null = null;
let resumeAfterPlayback = false;
let lastFailure: string | null = null;
let healthTimer: number | null = null;

function stopHealthTimer(): void {
  if (healthTimer !== null) {
    window.clearInterval(healthTimer);
    healthTimer = null;
  }
}

function publishHealth(): void {
  const state = useAppStore.getState();
  state.setReceiveHealth(
    deriveReceiveHealth(
      {
        listening: state.listening,
        starting: state.receiveStarting,
        error: state.receiveError,
        hidden: typeof document !== "undefined" && document.visibilityState === "hidden",
        level: state.level,
        lastAudioAt: state.lastAudioAt,
        lastLoudAt: state.lastLoudAt,
        lastFrameAt: state.lastFrameAt,
        lastPacketAt: state.lastPacketAt,
        framesSeen: state.receiveStats.framesSeen,
        framesDecoded: state.receiveStats.framesDecoded,
      },
      Date.now(),
    ),
  );
}

function startHealthTimer(): void {
  stopHealthTimer();
  publishHealth();
  healthTimer = window.setInterval(publishHealth, 1000);
  document.addEventListener("visibilitychange", publishHealth);
}

function stopHealthListener(): void {
  stopHealthTimer();
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", publishHealth);
  }
}

export function isSoundReceiveActive(): boolean {
  return controller !== null;
}

export function isAutoReceiveEnabled(): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    return localStorage.getItem(AUTO_RECEIVE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setAutoReceiveEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_RECEIVE_KEY, enabled ? "on" : "off");
  } catch {
    /* private mode */
  }
  if (enabled) void startSoundReceive();
  else void stopSoundReceive();
}

export async function startSoundReceive(): Promise<void> {
  if (controller) return;
  if (pending) return pending;

  const store = useAppStore.getState();
  store.setReceiveStarting(true);
  store.setReceiveError(null);
  store.resetReceiveTelemetry();
  publishHealth();
  const localAbort = new AbortController();
  abort = localAbort;

  pending = (async () => {
    try {
      const active = await engine.startSoundReceive(
        {
          onLevel: (level) => {
            const state = useAppStore.getState();
            state.noteReceiveAudio(level);
            state.setLevel(level);
          },
          onStats: (stats) => {
            const state = useAppStore.getState();
            state.noteReceiveFrame(stats.framesSeen, stats.framesDecoded);
            state.setReceiveStats(stats);
          },
          onManifest: (manifest) => {
            useAppStore.getState().noteReceivePacket();
            acceptManifest(manifest);
          },
          onProgress: (progress) => {
            useAppStore.getState().noteReceivePacket();
            acceptProgress(progress);
          },
          onComplete: (message) => {
            useAppStore.getState().noteReceivePacket();
            void acceptComplete(message);
          },
          onError: (message) => {
            const state = useAppStore.getState();
            state.setReceiveError(message);
            state.pushToast(message, "error");
            state.setListening(false);
            state.setLevel(0);
            // Release the capture graph. Dropping the reference alone left the
            // microphone, AudioContext and worker alive with no way to reach
            // them (stopSoundReceive had already lost the handle).
            const failed = controller;
            controller = null;
            lastFailure = message;
            if (failed) void failed.stop().catch(() => undefined);
            publishHealth();
          },
        },
        { signal: localAbort.signal },
      );
      if (localAbort.signal.aborted) {
        await active.stop().catch(() => undefined);
        return;
      }
      controller = active;
      lastFailure = null;
      const state = useAppStore.getState();
      state.setListening(true);
      state.setReceiveError(null);
      startHealthTimer();
    } catch (error) {
      if (localAbort.signal.aborted) return;
      const message = error instanceof Error ? error.message : formatMicError(error);
      const state = useAppStore.getState();
      state.setReceiveError(message);
      state.pushToast(message, "error");
      state.setListening(false);
      lastFailure = message;
    } finally {
      if (abort === localAbort) abort = null;
      pending = null;
      useAppStore.getState().setReceiveStarting(false);
      publishHealth();
    }
  })();

  return pending;
}

export async function stopSoundReceive(): Promise<void> {
  stopHealthListener();
  abort?.abort();
  abort = null;
  const active = controller;
  controller = null;
  pending = null;
  const state = useAppStore.getState();
  state.setListening(false);
  state.setLevel(0);
  state.setReceiveStarting(false);
  state.resetReceiveTelemetry();
  if (active) await active.stop().catch(() => undefined);
}

/** User-gesture retry for a dead capture graph. */
export async function restartSoundReceive(): Promise<void> {
  await stopSoundReceive();
  await startSoundReceive();
}

/** Stop listening while this device plays sound (avoids decoding our own speaker). */
export function pauseSoundReceiveForPlayback(): void {
  if (!controller && !pending && !abort) return;
  resumeAfterPlayback = true;
  void stopSoundReceive();
}

export function resumeSoundReceiveAfterPlayback(): void {
  if (!resumeAfterPlayback) return;
  resumeAfterPlayback = false;
  if (isAutoReceiveEnabled()) void startSoundReceive();
}

/**
 * Auto-start only when the browser already remembers mic permission. We never
 * pop a permission dialog on page load; first-time users tap the banner.
 */
export async function maybeAutoStartSound(): Promise<void> {
  if (controller || pending) return;
  if (!isAutoReceiveEnabled()) return;
  if (lastFailure !== null) return;
  if (typeof navigator === "undefined") return;
  try {
    const permissions = navigator.permissions;
    if (!permissions?.query) return;
    const status = await permissions.query({ name: "microphone" as PermissionName });
    if (status.state !== "granted") return;
  } catch {
    return;
  }
  await startSoundReceive();
}

/** Latest start failure, for the header banner / panel. */
export function soundReceiveFailure(): string | null {
  return lastFailure;
}

/** Test-only: tear down module state between jsdom cases. */
export async function resetSoundReceiveForTests(): Promise<void> {
  await stopSoundReceive();
  lastFailure = null;
  resumeAfterPlayback = false;
}
