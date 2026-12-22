import { storage } from "../lib/store.ts";

// What someone began to write, one draft per project. A draft holds everything about its job, so
// that nothing chosen for one job is silently there for the next.

export type Draft = {
  title: string;
  task: string;
  branch: string;
  priority: "urgent" | "normal" | "low";
  interactive: boolean;
  /** Other agents that do the same task beside it, for a person to choose from. */
  also: readonly string[];
  /** What was sent, and its key: sent again, also after a reload, it never makes a second job. */
  sent?: { body: string; key: string };
};
export type Drafts = {
  /** The project someone wrote for last. */
  last: string | null;
  /** By project. Under `""` what was written before one was chosen. */
  by: Readonly<Record<string, Draft>>;
};
export const blank: Draft = {
  title: "",
  task: "",
  branch: "",
  priority: "normal",
  interactive: false,
  also: [],
};
const written = (draft: Draft | undefined) => Boolean(draft && (draft.task || draft.title));

export const draftFor = ({ by }: Drafts, projectId: string | null): Draft => ({
  ...blank,
  ...by[projectId ?? ""],
});
export function write(all: Drafts, projectId: string | null, draft: Draft): Drafts {
  const { [projectId ?? ""]: _, ...others } = all.by;
  return written(draft)
    ? { last: projectId, by: { ...others, [projectId ?? ""]: draft } }
    : { last: all.last === projectId ? null : all.last, by: others };
}
/** The words move along to another project, unless a draft waits there already. */
export function move(all: Drafts, from: string | null, to: string): Drafts {
  if (written(all.by[to]) || !written(all.by[from ?? ""])) return { ...all, last: to };
  const { title, task, priority, interactive } = draftFor(all, from);
  return write(write(all, from, blank), to, { ...blank, title, task, priority, interactive });
}

/**
 * The project of a new job: what was asked for, else where the person is, else what they wrote for
 * or used last, else the only one. Null: it has to be chosen.
 */
export const projectOf = (
  candidates: readonly (string | null | undefined)[],
  startable: readonly { id: string }[],
): string | null =>
  candidates.find((id) => startable.some((p) => p.id === id)) ??
  (startable.length === 1 ? startable[0]!.id : null);

export const storedDrafts = (key: string) =>
  storage.read<Drafts>(`job.drafts.${key}`, { last: null, by: {} });
export const storeDrafts = (key: string, all: Drafts) =>
  storage.write(`job.drafts.${key}`, Object.keys(all.by).length ? all : null);
