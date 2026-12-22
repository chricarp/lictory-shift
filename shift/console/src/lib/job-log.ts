import type { JobEventView } from "@lictory/shift-contracts/api";
import { createStore, type Store } from "./store.ts";

export type LogState = {
  /** Ascending and without duplicates. */
  events: readonly JobEventView[];
  /** False until the first page arrived. */
  ready: boolean;
  /** Everything before the first loaded event has been read. */
  complete: boolean;
  loadingOlder: boolean;
  error: unknown;
};
type Range = { after?: number; before?: number; limit: number };
export type JobLog = {
  state: Store<LogState>;
  /** Reads what is new. Calls that arrive while one runs are joined into a single one after it. */
  refresh(): Promise<void>;
  loadOlder(): Promise<void>;
};
const PAGE = 300;
const OLDER = 500;

/** One job's log in memory: the newest page first, then what is new, and older pages on demand. */
export function createJobLog(fetchEvents: (range: Range) => Promise<JobEventView[]>): JobLog {
  const state = createStore<LogState>({
    events: [],
    ready: false,
    complete: false,
    loadingOlder: false,
    error: null,
  });
  let running: Promise<void> | null = null;
  let again = false;

  async function newest() {
    const { events, ready } = state.get();
    const last = events.at(-1)?.seq ?? 0;
    if (!ready) {
      const page = await fetchEvents({ limit: PAGE });
      state.set((s) => ({
        ...s,
        events: page,
        ready: true,
        complete: page.length < PAGE,
        error: null,
      }));
      return;
    }
    for (let after = last; ;) {
      const page = (await fetchEvents({ after, limit: OLDER })).filter((e) => e.seq > after);
      if (page.length) state.set((s) => ({ ...s, events: [...s.events, ...page], error: null }));
      else if (state.get().error) state.set((s) => ({ ...s, error: null }));
      if (page.length < OLDER) return;
      after = page.at(-1)!.seq;
    }
  }
  const refresh = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await newest();
        } catch (error) {
          state.set((s) => ({ ...s, error }));
          return;
        }
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  };
  return {
    state,
    refresh,
    loadOlder: async () => {
      const { events, complete, loadingOlder } = state.get();
      const first = events[0]?.seq;
      if (complete || loadingOlder || first === undefined) return;
      state.set((s) => ({ ...s, loadingOlder: true }));
      try {
        const page = (await fetchEvents({ before: first, limit: OLDER })).filter(
          (e) => e.seq < first,
        );
        state.set((s) => ({
          ...s,
          events: [...page, ...s.events],
          complete: page.length < OLDER,
          loadingOlder: false,
          error: null,
        }));
      } catch (error) {
        state.set((s) => ({ ...s, loadingOlder: false, error }));
      }
    },
  };
}
