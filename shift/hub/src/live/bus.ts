import type { Sql } from "postgres";

export type Notice = { organizationId: string; topic: string; id: string; projectId?: string };
export type Bus = {
  subscribe(listener: (notice: Notice) => void): () => void;
  /** Resolves true when a matching notice arrives, false after `ms` or when `signal` aborts. */
  wait(match: (notice: Notice) => boolean, ms: number, signal?: AbortSignal): Promise<boolean>;
  close(): Promise<void>;
};

/** One LISTEN connection per process. Needs a direct or session-pooled PostgreSQL connection. */
export async function openBus(sql: Sql): Promise<Bus> {
  const listeners = new Set<(notice: Notice) => void>();
  const { unlisten } = await sql.listen("shift", (payload) => {
    const notice = JSON.parse(payload) as Notice;
    for (const listener of listeners) listener(notice);
  });
  const subscribe: Bus["subscribe"] = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return {
    subscribe,
    wait: (match, ms, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(false);
        const end = (value: boolean) => {
          clearTimeout(timer);
          stop();
          signal?.removeEventListener("abort", aborted);
          resolve(value);
        };
        const aborted = () => end(false);
        const timer = setTimeout(aborted, ms);
        const stop = subscribe((notice) => match(notice) && end(true));
        signal?.addEventListener("abort", aborted);
      }),
    close: async () => {
      listeners.clear();
      await unlisten();
    },
  };
}
