import { useNavigate } from "@tanstack/react-router";
import { useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { useShortcuts } from "../lib/keys.ts";
import { createStore, storage } from "../lib/store.ts";
import { newJob, palette } from "./new-job-state.ts";

/** Letters as shortcuts can be turned off: speech input types them by accident (WCAG 2.1.4). */
export const letters = createStore(storage.read("letters", true));
letters.subscribe(() => storage.write("letters", letters.get()));
export const shortcutList: readonly [string, string][] = [
  ["mod+K", "Search and commands"],
  ["N", "New job"],
  ["/", "Search jobs"],
  ["J", "Next job, or file in a review"],
  ["K", "Previous job, or file"],
  ["N P", "Next and previous change in a review"],
  ["V", "Mark a file as viewed"],
  ["1", "Work"],
  ["2", "Projects"],
  ["3", "Fleet"],
  ["4", "Settings"],
];

/** Runs only while letters are shortcuts: not in the moment a dialog that takes them still loads. */
export const on = (run: () => void) => () => {
  if (letters.get() && !palette.get() && !newJob.get()) run();
};
export function useGlobalShortcuts() {
  const { startable } = useProjects();
  const { can } = useMe();
  const navigate = useNavigate();
  useShortcuts({
    "mod+k": () => palette.set((open) => !open),
    n: startable.length ? on(() => newJob.set({})) : undefined,
    "1": on(() => void navigate({ to: "/" })),
    "2": on(() => void navigate({ to: "/projects" })),
    "3": can("readFleet") ? on(() => void navigate({ to: "/fleet" })) : undefined,
    "4": on(() => void navigate({ to: "/settings" })),
  });
}
