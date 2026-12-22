import { useSyncExternalStore } from "react";

export type Store<T> = {
  get(): T;
  set(next: T | ((now: T) => T)): void;
  subscribe(listener: () => void): () => void;
};

export function createStore<T>(value: T): Store<T> {
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      const now = typeof next === "function" ? (next as (now: T) => T)(value) : next;
      if (Object.is(now, value)) return;
      value = now;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
export const useStore = <T>(store: Store<T>): T =>
  useSyncExternalStore(store.subscribe, store.get, store.get);

/** This browser's own choices. Storage may be full or forbidden, and then they last until reload. */
export const storage = {
  read<T>(key: string, fallback: T, area: "local" | "session" = "local"): T {
    try {
      const raw = globalThis[`${area}Storage`].getItem(`shift.${key}`);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  },
  write(key: string, value: unknown, area: "local" | "session" = "local"): void {
    try {
      if (value === null || value === "") globalThis[`${area}Storage`].removeItem(`shift.${key}`);
      else globalThis[`${area}Storage`].setItem(`shift.${key}`, JSON.stringify(value));
    } catch {}
  },
};
