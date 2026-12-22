import { createStore } from "../lib/store.ts";

/** Whether the composer is open, and for which project. */
export const newJob = createStore<{ projectId?: string } | null>(null);
export const palette = createStore(false);
