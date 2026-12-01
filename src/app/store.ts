import { create } from "zustand";
import { capHistory, clearHistoryDb, loadHistory, saveHistory } from "./history";
import type {
  AcousticProfileId,
  AppSettings,
  AppTab,
  ChannelChoice,
  HardwareDiagnosis,
  HistoryItem,
  LoopbackReport,
  OpticalDensityId,
  ReceivedItem,
  ReceiveHealth,
  ReceiveMode,
  ReceiveStats,
  Toast,
  ToastTone,
  TransportKind,
  UltrasonicSpectrumSnapshot,
} from "./types";
import { clamp, randomId } from "./util";

const SETTINGS_KEY = "sonicdrop:settings:v2";
const INSTALL_KEY = "sonicdrop:install-dismissed:v1";

const VALID_ACOUSTIC_PROFILES = new Set<AcousticProfileId>([
  "ultra-silent",
  "high-silent",
  "fast-silent",
  "robust-silent",
]);

const VALID_OPTICAL_DENSITIES = new Set<OpticalDensityId>(["robust", "balanced", "turbo"]);

/**
 * `autoCopy` is strictly off by default: sound and light are nearby broadcast
 * channels, so writing incoming text to the clipboard requires explicit opt-in.
 */
const DEFAULT_SETTINGS: AppSettings = {
  autoCopy: false,
  autoCompress: true,
  acousticProfile: "ultra-silent",
  acousticVolume: 18,
  acousticLoop: false,
  opticalDensity: "balanced",
  preferNativeBarcode: true,
};

function readJson<T>(key: string): T | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode — settings stay in memory */
  }
}

function readInitialSettings(): AppSettings {
  const stored = readJson<Partial<AppSettings>>(SETTINGS_KEY);
  if (!stored) return { ...DEFAULT_SETTINGS };
  return {
    autoCopy: typeof stored.autoCopy === "boolean" ? stored.autoCopy : DEFAULT_SETTINGS.autoCopy,
    autoCompress:
      typeof stored.autoCompress === "boolean" ? stored.autoCompress : DEFAULT_SETTINGS.autoCompress,
    acousticProfile:
      stored.acousticProfile && VALID_ACOUSTIC_PROFILES.has(stored.acousticProfile)
        ? stored.acousticProfile
        : DEFAULT_SETTINGS.acousticProfile,
    acousticVolume:
      typeof stored.acousticVolume === "number" && Number.isFinite(stored.acousticVolume)
        ? clamp(Math.round(stored.acousticVolume), 5, 25)
        : DEFAULT_SETTINGS.acousticVolume,
    acousticLoop:
      typeof stored.acousticLoop === "boolean" ? stored.acousticLoop : DEFAULT_SETTINGS.acousticLoop,
    opticalDensity:
      stored.opticalDensity && VALID_OPTICAL_DENSITIES.has(stored.opticalDensity)
        ? stored.opticalDensity
        : DEFAULT_SETTINGS.opticalDensity,
    preferNativeBarcode:
      typeof stored.preferNativeBarcode === "boolean"
        ? stored.preferNativeBarcode
        : DEFAULT_SETTINGS.preferNativeBarcode,
  };
}

function readInstallDismissed(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(INSTALL_KEY) === "1";
  } catch {
    return false;
  }
}

export interface AppState {
  tab: AppTab;
  sendChannel: ChannelChoice;
  receiveMode: ReceiveMode;
  draftText: string;

  settings: AppSettings;
  settingsOpen: boolean;

  toasts: Toast[];
  incoming: ReceivedItem[];
  history: HistoryItem[];
  historyLoaded: boolean;

  listening: boolean;
  receiveStarting: boolean;
  receiveError: string | null;
  level: number;
  spectrum: UltrasonicSpectrumSnapshot | null;
  hwDiagnosis: HardwareDiagnosis | null;
  hwCheckRunning: boolean;
  receiveStats: ReceiveStats;
  receiveHealth: ReceiveHealth;
  lastAudioAt: number;
  lastLoudAt: number;
  lastFrameAt: number;
  lastPacketAt: number;

  loopback: { acoustic?: LoopbackReport; optical?: LoopbackReport };
  loopbackRunning: { acoustic: boolean; optical: boolean };

  installDismissed: boolean;
  installPromptReady: boolean;

  setTab(tab: AppTab): void;
  setSendChannel(channel: ChannelChoice): void;
  setReceiveMode(mode: ReceiveMode): void;
  setDraftText(text: string): void;
  setSettingsOpen(open: boolean): void;
  updateSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void;

  pushToast(message: string, tone?: ToastTone): string;
  removeToast(id: string): void;

  addIncoming(item: ReceivedItem): void;
  patchIncoming(id: string, patch: Partial<ReceivedItem>): void;
  resetIncoming(): void;

  setListening(listening: boolean): void;
  setReceiveStarting(starting: boolean): void;
  setReceiveError(error: string | null): void;
  setLevel(level: number): void;
  setSpectrum(snapshot: UltrasonicSpectrumSnapshot | null): void;
  setHwDiagnosis(diagnosis: HardwareDiagnosis | null): void;
  setHwCheckRunning(running: boolean): void;
  setReceiveStats(stats: ReceiveStats): void;
  setReceiveHealth(health: ReceiveHealth): void;
  noteReceiveAudio(level: number, now?: number): void;
  noteReceiveFrame(framesSeen: number, framesDecoded: number, now?: number): void;
  noteReceivePacket(now?: number): void;
  resetReceiveTelemetry(): void;

  setLoopback(transport: TransportKind, report: LoopbackReport): void;
  setLoopbackRunning(transport: TransportKind, running: boolean): void;

  loadHistory(): Promise<void>;
  addHistory(item: HistoryItem): void;
  clearAllHistory(): Promise<void>;

  dismissInstallBanner(): void;
  setInstallPromptReady(ready: boolean): void;
}

export const useAppStore = create<AppState>()((set, get) => ({
  tab: "receive",
  sendChannel: "auto",
  receiveMode: "acoustic",
  draftText: "",

  settings: readInitialSettings(),
  settingsOpen: false,

  toasts: [],
  incoming: [],
  history: [],
  historyLoaded: false,

  listening: false,
  receiveStarting: false,
  receiveError: null,
  level: 0,
  spectrum: null,
  hwDiagnosis: null,
  hwCheckRunning: false,
  receiveStats: { framesSeen: 0, framesDecoded: 0, framesFailed: 0 },
  receiveHealth: {
    state: "off",
    lastAudioAgeMs: null,
    lastFrameAgeMs: null,
    lastPacketAgeMs: null,
  },
  lastAudioAt: 0,
  lastLoudAt: 0,
  lastFrameAt: 0,
  lastPacketAt: 0,

  loopback: {},
  loopbackRunning: { acoustic: false, optical: false },

  installDismissed: readInstallDismissed(),
  installPromptReady: false,

  setTab: (tab) => set({ tab }),
  setSendChannel: (sendChannel) => set({ sendChannel }),
  setReceiveMode: (receiveMode) => set({ receiveMode }),
  setDraftText: (draftText) => set({ draftText }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),

  updateSetting: (key, value) => {
    const nextValue =
      key === "acousticVolume" && typeof value === "number"
        ? (clamp(Math.round(value), 5, 25) as AppSettings[typeof key])
        : value;
    const settings = { ...get().settings, [key]: nextValue };
    set({ settings });
    writeJson(SETTINGS_KEY, settings);
  },

  pushToast: (message, tone = "info") => {
    const id = randomId("toast");
    set((state) => ({ toasts: [...state.toasts.slice(-3), { id, message, tone }] }));
    if (typeof window !== "undefined") {
      window.setTimeout(() => {
        set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
      }, 4200);
    }
    return id;
  },

  removeToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),

  addIncoming: (item) => {
    set((state) => {
      const existing = state.incoming.findIndex((entry) => entry.id === item.id);
      if (existing === -1) return { incoming: [item, ...state.incoming].slice(0, 16) };
      const next = [...state.incoming];
      next[existing] = { ...next[existing]!, ...item };
      return { incoming: next };
    });
  },

  patchIncoming: (id, patch) => {
    set((state) => ({
      incoming: state.incoming.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    }));
  },

  resetIncoming: () => set({ incoming: [] }),

  setListening: (listening) => set({ listening }),
  setReceiveStarting: (receiveStarting) => set({ receiveStarting }),
  setReceiveError: (receiveError) => set({ receiveError }),
  setLevel: (level) => set({ level: clamp(level, 0, 1) }),
  setSpectrum: (spectrum) => set({ spectrum }),
  setHwDiagnosis: (hwDiagnosis) => set({ hwDiagnosis }),
  setHwCheckRunning: (hwCheckRunning) => set({ hwCheckRunning }),
  setReceiveStats: (receiveStats) => set({ receiveStats }),
  setReceiveHealth: (receiveHealth) => set({ receiveHealth }),

  noteReceiveAudio: (level, now = Date.now()) =>
    set((state) => ({
      lastAudioAt: now,
      lastLoudAt: level >= 0.02 ? now : state.lastLoudAt,
    })),

  noteReceiveFrame: (framesSeen, framesDecoded, now = Date.now()) =>
    set((state) => ({
      lastFrameAt: framesSeen > state.receiveStats.framesSeen ? now : state.lastFrameAt,
      lastPacketAt:
        framesDecoded > state.receiveStats.framesDecoded ? now : state.lastPacketAt,
    })),

  noteReceivePacket: (now = Date.now()) => set({ lastFrameAt: now, lastPacketAt: now }),

  resetReceiveTelemetry: () =>
    set({
      spectrum: null,
      receiveHealth: {
        state: "off",
        lastAudioAgeMs: null,
        lastFrameAgeMs: null,
        lastPacketAgeMs: null,
      },
      lastAudioAt: 0,
      lastLoudAt: 0,
      lastFrameAt: 0,
      lastPacketAt: 0,
    }),

  setLoopback: (transport, report) =>
    set((state) => ({
      loopback: { ...state.loopback, [transport]: report },
      loopbackRunning: { ...state.loopbackRunning, [transport]: false },
    })),

  setLoopbackRunning: (transport, running) =>
    set((state) => ({
      loopbackRunning: { ...state.loopbackRunning, [transport]: running },
    })),

  loadHistory: async () => {
    if (get().historyLoaded) return;
    if (typeof indexedDB === "undefined") return;
    const history = await loadHistory();
    set((state) => {
      const loadedIds = new Set(history.map((item) => item.id));
      const pending = state.history.filter((item) => !loadedIds.has(item.id));
      return { history: capHistory([...pending, ...history]), historyLoaded: true };
    });
  },

  addHistory: (item) => {
    set((state) => {
      const history = capHistory([item, ...state.history.filter((entry) => entry.id !== item.id)]);
      void saveHistory(history);
      return { history };
    });
  },

  clearAllHistory: async () => {
    set({ history: [] });
    await clearHistoryDb();
  },

  dismissInstallBanner: () => {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(INSTALL_KEY, "1");
    } catch {
      /* ignore */
    }
    set({ installDismissed: true });
  },

  setInstallPromptReady: (installPromptReady) => set({ installPromptReady }),
}));
