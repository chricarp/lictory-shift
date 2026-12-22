import { createStore } from "../lib/store.ts";

/** Whether the composer is open, for which project, and with what task to begin with. */
export const newJob = createStore<{ projectId?: string; task?: string } | null>(null);
export const palette = createStore(false);
