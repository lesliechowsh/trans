/**
 * Always-on ultrasonic receiver service living outside React.
 *
 * Keeps microphone listening alive across tab switches (`发送` <-> `接收`),
 * automatically pauses during local ultrasonic playback to prevent self-decoding
 * and iOS Safari VPIO duplex mode, streams live 18–22 kHz spectrum telemetry,
 * and exposes the 2-second hardware self-check.
 */

import * as engine from "./engine";
import { deriveReceiveHealth } from "./receive-health";
import { useAppStore } from "./store";
import type { AcousticReceiveController, HardwareDiagnosis } from "./types";
import { acceptIncomingProgress, handleCompletedEnvelope } from "./useIncoming";
import { formatMicError } from "./util";

const AUTO_RECEIVE_KEY = "sonicdrop.autoReceive";

let controller: AcousticReceiveController | null = null;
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
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", publishHealth);
  }
}

function stopHealthListener(): void {
  stopHealthTimer();
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", publishHealth);
  }
}

export function isAcousticReceiveActive(): boolean {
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
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(AUTO_RECEIVE_KEY, enabled ? "on" : "off");
    }
  } catch {
    /* private mode */
  }
  if (enabled) void startAcousticReceiveService();
  else void stopAcousticReceiveService();
}

export async function startAcousticReceiveService(): Promise<void> {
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
      const active = await engine.startAcousticReceive(
        {
          onLevel: (level) => {
            const state = useAppStore.getState();
            state.noteReceiveAudio(level);
            state.setLevel(level);
          },
          onSpectrum: (snapshot) => {
            useAppStore.getState().setSpectrum(snapshot);
          },
          onStats: (stats) => {
            const state = useAppStore.getState();
            state.noteReceiveFrame(stats.framesSeen, stats.framesDecoded);
            state.setReceiveStats(stats);
          },
          onProgress: (progress) => {
            useAppStore.getState().noteReceivePacket();
            acceptIncomingProgress(
              "acoustic",
              progress.msgId,
              progress.received,
              progress.required,
              progress.transferLength,
            );
          },
          onEnvelope: (envelopeBytes, msgId) => {
            useAppStore.getState().noteReceivePacket();
            void handleCompletedEnvelope(envelopeBytes, "acoustic", msgId);
          },
          onError: (message) => {
            const state = useAppStore.getState();
            state.setReceiveError(message);
            state.pushToast(message, "error");
            state.setListening(false);
            state.setLevel(0);
            state.setSpectrum(null);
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
    } catch (error: unknown) {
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

export async function stopAcousticReceiveService(): Promise<void> {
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

/** Run the 2-second ultrasonic microphone hardware self-check (starts mic if needed). */
export async function runUltrasonicHardwareCheck(): Promise<HardwareDiagnosis | null> {
  const store = useAppStore.getState();
  if (store.hwCheckRunning) return null;
  store.setHwCheckRunning(true);
  try {
    if (!controller) {
      await startAcousticReceiveService();
    }
    if (!controller) {
      return null;
    }
    const diagnosis = await controller.runHardwareCheck();
    useAppStore.getState().setHwDiagnosis(diagnosis);
    return diagnosis;
  } finally {
    useAppStore.getState().setHwCheckRunning(false);
  }
}

/** Pause listening while local speaker plays ultrasonic bursts (avoids self-decode & iOS VPIO). */
export function pauseAcousticReceiveForPlayback(): void {
  if (!controller && !pending && !abort) return;
  resumeAfterPlayback = true;
  void stopAcousticReceiveService();
}

export function resumeAcousticReceiveAfterPlayback(): void {
  if (!resumeAfterPlayback) return;
  resumeAfterPlayback = false;
  if (isAutoReceiveEnabled()) void startAcousticReceiveService();
}

/** Auto-start listening silently when mic permission was already granted. */
export async function maybeAutoStartAcousticReceive(): Promise<void> {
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
  await startAcousticReceiveService();
}

/** Test-only teardown between jsdom runs. */
export async function resetAcousticReceiveForTests(): Promise<void> {
  await stopAcousticReceiveService();
  lastFailure = null;
  resumeAfterPlayback = false;
}
