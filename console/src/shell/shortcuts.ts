import { useProjects } from "../lib/queries.ts";
import { holdKeys, useShortcuts } from "../lib/keys.ts";
import { createStore, storage } from "../lib/store.ts";
import { composeJob, newJob, palette } from "./new-job-state.ts";

/** Letters as shortcuts can be turned off: speech input types them by accident (WCAG 2.1.4). */
export const letters = createStore(storage.read("letters", true));
letters.subscribe(() => storage.write("letters", letters.get()));
export const shortcutList: readonly [string, string][] = [
  ["mod+K", "Search and commands"],
  ["N", "New job"],
  ["/", "Search"],
  ["M", "Message the agent"],
  ["J", "Next job, or file in a review"],
  ["K", "Previous job, or file"],
  ["N P", "Next and previous change in a review"],
  ["V", "Mark a file as viewed"],
  ["G", "Next job that needs you, after deciding on one"],
  ["?", "These shortcuts"],
  ["1 2 3", "Press a button of the chosen row in Needs you"],
];

newJob.subscribe(() => holdKeys(newJob.get() !== null));
palette.subscribe(() => holdKeys(palette.get()));

export const shortcutHelp = createStore(false);
/** Runs only while letters are shortcuts: not in the moment a dialog that takes them still loads. */
export const on = (run: () => void) => () => {
  if (letters.get() && !palette.get() && !newJob.get()) run();
};
export function useGlobalShortcuts() {
  const { startable } = useProjects();
  useShortcuts({
    "mod+k": () => palette.set((open) => !open),
    n: startable.length ? on(composeJob) : undefined,
    "/": on(() => palette.set(true)),
    "?": on(() => shortcutHelp.set(true)),
  });
}
