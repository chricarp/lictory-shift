import { forLater, type Attached } from "../job/attached.ts";
import { storage } from "../lib/store.ts";

// What someone began to write, one draft per project. A draft holds everything about its job, so
// that nothing chosen for one job is silently there for the next.

export type Draft = Attached & {
  task: string;
  branch: string;
  /** The number of a pull request to repair, instead of a base branch. */
  pull: string;
  interactive: boolean;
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
  task: "",
  branch: "",
  pull: "",
  interactive: false,
  files: [],
};
const written = (draft: Draft | undefined) =>
  Boolean(draft?.task || draft?.pull || draft?.files?.length);

export const draftFor = ({ by }: Drafts, projectId: string | null): Draft => ({
  ...blank,
  ...by[projectId ?? ""],
});
export function write(all: Drafts, projectId: string | null, draft: Draft): Drafts {
  return { last: projectId, by: { ...all.by, [projectId ?? ""]: draft } };
}
/** What is worth keeping when the dialog goes away: drafts that say something. */
export const kept = ({ last, by }: Drafts): Drafts => ({
  last: written(by[last ?? ""]) ? last : null,
  by: Object.fromEntries(Object.entries(by).filter(([, draft]) => written(draft))),
});
/** The words move along to another project, unless a draft waits there already. */
export function move(all: Drafts, from: string | null, to: string): Drafts {
  if (written(all.by[to])) return { ...all, last: to };
  const { branch: _, pull: __, sent: ___, ...draft } = draftFor(all, from);
  return write(write(all, from, blank), to, { ...blank, ...draft });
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

/** Of this page, with their files. */
const here = new Map<string, Drafts>();
export const storedDrafts = (key: string) =>
  here.get(key) ?? storage.read<Drafts>(`job.drafts.${key}`, { last: null, by: {} });
export const storeDrafts = (key: string, all: Drafts) => {
  const drafts = kept(all);
  here.set(key, drafts);
  const by = Object.entries(drafts.by).map(([id, draft]) => [id, forLater(draft)]);
  storage.write(`job.drafts.${key}`, by.length ? { ...drafts, by: Object.fromEntries(by) } : null);
};
