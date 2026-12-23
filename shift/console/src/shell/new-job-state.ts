import { createStore } from "../lib/store.ts";

/** Whether the composer is open, for which project, and with what task to begin with. */
export const newJob = createStore<{ projectId?: string; task?: string } | null>(null);
/** For the project in view, if there is one. */
export const composeJob = () => {
  const projectId =
    /^\/projects\/([^/]+)/.exec(location.pathname)?.[1] ??
    new URLSearchParams(location.search).get("project");
  newJob.set(projectId ? { projectId } : {});
};
/** The failed job somebody is on the way to, to try it again with something changed. */
export const retrying = createStore<string | null>(null);
export const palette = createStore(false);
