import { clear, get, set } from "idb-keyval";
import type { HistoryItem } from "./types";

const HISTORY_KEY = "sonicdrop:history:v1";
const HISTORY_LIMIT = 50;
const HISTORY_BYTES_LIMIT = 20 * 1024 * 1024;

function hasIndexedDb(): boolean {
  try {
    return typeof indexedDB !== "undefined";
  } catch {
    return false;
  }
}

/** Keep the newest items, capped to 50 entries and 20 MB total content. */
export function capHistory(items: HistoryItem[]): HistoryItem[] {
  const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt).slice(0, HISTORY_LIMIT);
  const kept: HistoryItem[] = [];
  let total = 0;
  for (const item of sorted) {
    const size = Number.isFinite(item.size) ? Math.max(0, item.size) : 0;
    if (total + size > HISTORY_BYTES_LIMIT) break;
    total += size;
    kept.push(item);
  }
  return kept;
}

export async function loadHistory(): Promise<HistoryItem[]> {
  if (!hasIndexedDb()) return [];
  try {
    const value = await get<HistoryItem[]>(HISTORY_KEY);
    if (!Array.isArray(value)) return [];
    return capHistory(value.filter((item) => item && typeof item.id === "string"));
  } catch {
    return [];
  }
}

export async function saveHistory(items: HistoryItem[]): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    await set(HISTORY_KEY, capHistory(items));
  } catch {
    /* quota or private mode — history is a convenience, not a blocker */
  }
}

export async function clearHistoryDb(): Promise<void> {
  if (!hasIndexedDb()) return;
  try {
    await clear();
  } catch {
    /* ignore */
  }
}
