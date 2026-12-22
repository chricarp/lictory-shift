import { useNavigate } from "@tanstack/react-router";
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
  ["J", "Next job"],
  ["K", "Previous job"],
  ["1", "Work"],
  ["2", "Projects"],
  ["3", "Fleet"],
  ["4", "Settings"],
];

export function useGlobalShortcuts() {
  const navigate = useNavigate();
  const on = (run: () => void) => () => {
    if (letters.get()) run();
  };
  useShortcuts({
    "mod+k": () => palette.set((open) => !open),
    n: on(() => newJob.set({})),
    "1": on(() => void navigate({ to: "/" })),
    "2": on(() => void navigate({ to: "/projects" })),
    "3": on(() => void navigate({ to: "/fleet" })),
    "4": on(() => void navigate({ to: "/settings" })),
  });
}
