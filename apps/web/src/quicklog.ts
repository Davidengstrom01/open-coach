import { api, ApiError } from "./api.ts";

/**
 * One-tap logs that survive a lost connection: each tap is stored on the phone first, sent when
 * possible, and the server ignores a tap it has already logged (same id).
 */
export type QuickLog = { clientId: string; kind: "water"; ml: number; at: string } | { clientId: string; kind: "meal"; mealId: string; at: string } | { clientId: string; kind: "weight"; kg: number; at: string };
export type Draft = { kind: "water"; ml: number } | { kind: "meal"; mealId: string } | { kind: "weight"; kg: number };

const KEY = "oc.quicklog.queue";
const listeners = new Set<() => void>();

function load(): QuickLog[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as QuickLog[];
  } catch {
    return [];
  }
}
function save(q: QuickLog[]) {
  localStorage.setItem(KEY, JSON.stringify(q));
  listeners.forEach((l) => l());
}

export const pendingCount = () => load().length;
export function onQueueChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

let flushing: Promise<void> | null = null;

/** Sends what is waiting, oldest first. Stops at the first network failure and tries later. */
export function flushQueue(): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    for (const item of load()) {
      try {
        await api("/api/quicklog", item);
      } catch (err) {
        if (!(err instanceof ApiError)) return; // offline: keep it for later
        // The server refused it (e.g. the meal was deleted): drop it rather than retry forever.
      }
      save(load().filter((x) => x.clientId !== item.clientId));
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** Queue a tap and try to send it now. Resolves true when it reached the server. */
export async function quickLog(draft: Draft): Promise<boolean> {
  const item = { ...draft, clientId: crypto.randomUUID(), at: new Date().toISOString() } as QuickLog;
  save([...load(), item]);
  await flushQueue();
  return !load().some((x) => x.clientId === item.clientId);
}

if (typeof window !== "undefined") {
  addEventListener("online", () => void flushQueue());
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void flushQueue());
  void flushQueue();
}
