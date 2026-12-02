import { create } from "zustand";
import { capHistory, clearHistoryDb, loadHistory, saveHistory } from "./history";
import type {
  AppSettings,
  AppTab,
  HistoryItem,
  LoopbackReport,
  ReceivedItem,
  Toast,
  ToastTone,
  TransportKind,
} from "./types";
import { randomId } from "./util";

const SETTINGS_KEY = "sonicdrop:settings:v4";
const INSTALL_KEY = "sonicdrop:install-dismissed:v1";

/**
 * Both `autoCopy` and `autoCompress` are off by default:
 * - writing incoming text to the clipboard requires explicit user opt-in;
 * - image transfers stay 100% lossless original unless the user explicitly
 *   confirms lossy compression.
 */
const DEFAULT_SETTINGS: AppSettings = {
  autoCopy: false,
  autoCompress: false,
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
  draftText: string;

  settings: AppSettings;
  settingsOpen: boolean;

  toasts: Toast[];
  incoming: ReceivedItem[];
  history: HistoryItem[];
  historyLoaded: boolean;

  loopback: { optical?: LoopbackReport };
  loopbackRunning: { optical: boolean };

  installDismissed: boolean;
  installPromptReady: boolean;

  setTab(tab: AppTab): void;
  setDraftText(text: string): void;
  setSettingsOpen(open: boolean): void;
  updateSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void;

  pushToast(message: string, tone?: ToastTone): string;
  removeToast(id: string): void;

  addIncoming(item: ReceivedItem): void;
  patchIncoming(id: string, patch: Partial<ReceivedItem>): void;
  resetIncoming(): void;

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
  draftText: "",

  settings: readInitialSettings(),
  settingsOpen: false,

  toasts: [],
  incoming: [],
  history: [],
  historyLoaded: false,

  loopback: {},
  loopbackRunning: { optical: false },

  installDismissed: readInstallDismissed(),
  installPromptReady: false,

  setTab: (tab) => set({ tab }),
  setDraftText: (draftText) => set({ draftText }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),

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
