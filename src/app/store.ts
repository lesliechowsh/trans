import { create } from "zustand";
import { capHistory, clearHistoryDb, loadHistory, saveHistory } from "./history";
import type {
  AppMode,
  AppSettings,
  AudibleCheck,
  HistoryItem,
  LightMode,
  LoopbackReport,
  ReceivedItem,
  ReceiveHealth,
  ReceiveStats,
  Toast,
  ToastTone,
  Transport,
} from "./types";
import { randomId } from "./util";

const SETTINGS_KEY = "sonicdrop:settings:v1";
const INSTALL_KEY = "sonicdrop:install-dismissed:v1";

/**
 * `autoCopy` is off by default. Sound and light are broadcast channels: anyone
 * in earshot or line of sight can send text that lands here, so writing it into
 * the clipboard without a deliberate action hands strangers control of what the
 * user pastes next. Opting in is one switch; opting out costs a hijack.
 */
const DEFAULT_SETTINGS: AppSettings = {
  autoCopy: false,
  autoCompress: true,
  soundBand: "standard",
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
    autoCopy: typeof stored.autoCopy === "boolean" ? stored.autoCopy : false,
    autoCompress: typeof stored.autoCompress === "boolean" ? stored.autoCompress : true,
    soundBand: stored.soundBand === "compat" ? "compat" : "standard",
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
  mode: AppMode;
  lightMode: LightMode;
  settings: AppSettings;
  settingsOpen: boolean;
  /** Sender output preflight; deliberately session-only, never persisted. */
  audibleCheck: AudibleCheck;

  toasts: Toast[];
  incoming: ReceivedItem[];
  history: HistoryItem[];
  historyLoaded: boolean;

  listening: boolean;
  receiveStarting: boolean;
  receiveError: string | null;
  level: number;
  receiveStats: ReceiveStats;
  receiveHealth: ReceiveHealth;
  lastAudioAt: number;
  lastLoudAt: number;
  lastFrameAt: number;
  lastPacketAt: number;

  loopback: { sound?: LoopbackReport; light?: LoopbackReport };
  loopbackRunning: { sound: boolean; light: boolean };

  installDismissed: boolean;
  installPromptReady: boolean;

  setMode(mode: AppMode): void;
  setLightMode(mode: LightMode): void;
  setSettingsOpen(open: boolean): void;
  updateSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void;
  setAudibleCheck(patch: Partial<AudibleCheck>): void;
  resetAudibleCheck(): void;

  pushToast(message: string, tone?: ToastTone): string;
  removeToast(id: string): void;

  addIncoming(item: ReceivedItem): void;
  patchIncoming(id: string, patch: Partial<ReceivedItem>): void;
  resetIncoming(): void;

  setListening(listening: boolean): void;
  setReceiveStarting(starting: boolean): void;
  setReceiveError(error: string | null): void;
  setLevel(level: number): void;
  setReceiveStats(stats: ReceiveStats): void;
  setReceiveHealth(health: ReceiveHealth): void;
  noteReceiveAudio(level: number, now?: number): void;
  noteReceiveFrame(framesSeen: number, framesDecoded: number, now?: number): void;
  noteReceivePacket(now?: number): void;
  resetReceiveTelemetry(): void;

  setLoopback(transport: Transport, report: LoopbackReport): void;
  setLoopbackRunning(transport: Transport, running: boolean): void;

  loadHistory(): Promise<void>;
  addHistory(item: HistoryItem): void;
  clearAllHistory(): Promise<void>;

  dismissInstallBanner(): void;
  setInstallPromptReady(ready: boolean): void;
}

export const useAppStore = create<AppState>()((set, get) => ({
  // Open on the inbox: the app is always listening, so receiving is home.
  mode: "receive",
  lightMode: "send",
  settings: readInitialSettings(),
  settingsOpen: false,
  audibleCheck: { status: "unchecked", tone: "idle", reason: null },

  toasts: [],
  incoming: [],
  history: [],
  historyLoaded: false,

  listening: false,
  receiveStarting: false,
  receiveError: null,
  level: 0,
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
  loopbackRunning: { sound: false, light: false },

  installDismissed: readInstallDismissed(),
  installPromptReady: false,

  setMode: (mode) => set({ mode }),
  setLightMode: (lightMode) => set({ lightMode }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),

  setAudibleCheck: (patch) => set((state) => ({ audibleCheck: { ...state.audibleCheck, ...patch } })),
  resetAudibleCheck: () =>
    set({ audibleCheck: { status: "unchecked", tone: "idle", reason: null } }),

  updateSetting: (key, value) => {
    const settings = { ...get().settings, [key]: value };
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
      if (existing === -1) return { incoming: [item, ...state.incoming].slice(0, 12) };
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
  setLevel: (level) => set({ level: Math.max(0, Math.min(1, level)) }),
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
    // Unit tests / private contexts without IndexedDB: keep the empty state.
    if (typeof indexedDB === "undefined") return;
    const history = await loadHistory();
    set((state) => {
      // Keep anything received while IndexedDB was loading.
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
