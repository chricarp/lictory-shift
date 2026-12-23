import type { ProjectPolicy } from "@lictory/shift-contracts";
import type { Evidence } from "../domain/gates.ts";

export type Proof = {
  kind: "check" | "review";
  accountId?: string;
  userId?: string | null;
  feedbackId?: string;
  tolerated?: boolean;
  name: string;
  conclusion: Evidence["conclusion"];
  url: string | null;
  detail: string | null;
};
export type Pull = {
  number: number;
  url: string;
  headSha: string;
  state: "open" | "merged" | "closed";
  mergedSha: string | null;
  draft: boolean;
  /** The branch it merges into. */
  base: string;
  baseSha?: string;
  update?: "conflict" | "behind" | "checking";
};
/** Numbers of issues and pull requests overlap on GitLab. */
export type Ref = { number: number; pull: boolean };
export type Issue = Ref & { url: string; title: string; body: string; labels: string[] };
/** One pull request in a list of many. What Shift looks at in it changed if its mark did. */
export type Glance = {
  number: number;
  mark: string;
  /** The same for the branch it merges into, which matters where Shift keeps it up to date. */
  base: string;
  /** A check failed, it conflicts, or somebody asks for changes. */
  broken: boolean;
};
/** An open pull request as its people made it. `fork`: its branch is in another repository. */
export type Theirs = {
  title: string;
  body: string;
  branch: string;
  base: string;
  open: boolean;
  fork: boolean;
};
/** Who made something: accounts on the host, and the addresses in its commits. */
export type Authors = { accounts: string[]; emails: string[] };
export type Repository = {
  fullName: string;
  cloneUrl: string;
  defaultBranch: string;
  /** False: this credential may read it, not push to it. */
  canPush: boolean;
};
export type Method = ProjectPolicy["mergeMethod"];
/** One run of a workflow, or of GitLab's pipeline. A rerun is the same run with a later revision. */
export type Run = {
  workflow: string;
  name: string;
  id: number;
  revision: number;
  head: string;
  url: string;
  at: string;
  state: "running" | "passed" | "failed" | "canceled";
  /** It ran more than once. Absent where the host does not say so. */
  reran?: boolean;
  /** Why the host ended the whole run itself. */
  outside?: string;
};
/** A job that failed in a run. */
export type Failed = {
  name: string;
  url: string | null;
  /** The host's own word for a failure that is not the code's: a lost runner, an image it could not get. */
  outside: string | null;
  /** Where the host names them. */
  tests: string[];
  detail: string | null;
  /** What it said when it failed before in the same run. Null: this was the first time. */
  earlier: string | null;
};
export type Host = {
  /** Runs of this branch that say something about it, the newest first. */
  runs(branch: string): Promise<Run[]>;
  /** What failed in a run, with its logs. */
  failures(run: Run): Promise<Failed[]>;
  /**
   * Whether running it again only checks something. A host also runs what waited for the failed job.
   * False where it could deploy or publish, where a person started it, or where nobody can tell.
   */
  repeatable(run: Run): Promise<boolean>;
  /** Runs again what failed. */
  rerun(run: Run): Promise<void>;
  /** Finds the open pull of this branch, or the one that carries `head`. Names are reused; commits are not. */
  findOrCreate(
    branch: string,
    base: string,
    title: string,
    body: string,
    head: string,
    replaceClosed?: boolean,
  ): Promise<number>;
  /** Without a base it may merge anywhere: people may have changed that. */
  read(number: number, branch: string, base: string | null): Promise<Pull>;
  theirs(number: number): Promise<Theirs>;
  authors(number: number): Promise<Authors>;
  /** The commit a branch is on. A host tells its pull request a few seconds later. */
  head(branch: string): Promise<string>;
  checks(head: string): Promise<Proof[]>;
  /**
   * `theirs`: people talk to each other there. Only what somebody who asks for changes says, or what
   * names Shift, is for the agent. The rest is context.
   */
  reviews(number: number, head: string, theirs?: boolean): Promise<Proof[]>;
  compare(
    number: number,
    head: string,
    review: boolean,
  ): Promise<{ files: string[]; diff: string | null }>;
  inQueue?(): Promise<boolean>;
  merge(number: number, head: string, method: Method): Promise<void | "queued">;
  status(head: string, passed: boolean, url: string): Promise<void>;
  /** Open issues with this label. */
  issues(label: string): Promise<Issue[]>;
  /** The open pull requests with a label, or some by number, in a few requests for all of them. */
  glance(of: { label: string } | { numbers: number[] }): Promise<Glance[]>;
  openLabels(on: Ref): Promise<string[]>;
  /** The person who applied the label that is there now. Null for a bot. */
  labeler(
    on: Ref,
    label: string,
  ): Promise<{ user: string; account: string | null; at: string } | null>;
  /** Who changed the text since then, bots included. */
  editors(on: Ref, since: string): Promise<string[]>;
  canWrite(user: string): Promise<boolean>;
  /** The one comment of a job, made or changed. `alert`: made anew at the end, so that people hear of it. */
  comment(on: Ref, jobId: string, body: string, alert?: boolean): Promise<void>;
};
export const FAILURES = 5;
/** Refusing one rerun too many costs an agent, one too few a deployment. */
const OUTWARD = /^[\s-]*environment\s*:|deploy|publish|(?<!--)\brelease\b(?![/-])/im;
export const actsOutside = (workflow: string) => OUTWARD.test(workflow.replace(/^\s*#.*$/gm, ""));
const MARK = "<!-- shift:";
export const marker = (jobId: string) => MARK + jobId + " -->";
/** A token may be a person's own. What Shift said with it is no feedback. */
export const isOurs = (comment: string) => comment.includes(MARK);
export const mentions = (text: string, slug?: string) =>
  [...text.matchAll(/(?:^|\s)@([a-z0-9-]+)/gi)].some(([, name]) =>
    ["shift", "lictory-shift", slug?.toLowerCase()].includes(name!.toLowerCase()),
  );
/** Keeps one comment with this mark. Deletes only what the account that now wrote the new one made. */
export async function oneComment(
  body: string,
  mark: string,
  alert: boolean,
  {
    all,
    make,
    change,
    remove,
  }: {
    all: { id: number; by: number | undefined; body: string }[];
    make(): Promise<number | undefined>;
    change(id: number): Promise<unknown>;
    remove(id: number): Promise<unknown>;
  },
) {
  const mine = all.filter((c) => c.body.trimEnd().endsWith(mark));
  const last = mine.at(-1);
  if (last?.body === body) return;
  if (last && !alert) return void (await change(last.id));
  const by = await make();
  for (const c of mine) if (by && c.by === by) await remove(c.id);
}
/** What a pull request's commits say about who made them. */
export const people = (accounts: unknown[], emails: (string | null | undefined)[]): Authors => ({
  accounts: [...new Set(accounts.filter(Boolean).map(String))],
  emails: [...new Set(emails.filter((e) => !!e).map((e) => e!.toLowerCase()))],
});
/** Resolve conflicting results before reading logs. An unrecognized job still counts:
 * its failure may belong to a different workflow with the same check name. */
export async function latestChecks<T extends { id?: number | undefined; name: string }>(
  rows: T[],
  result: (row: T) => string,
  identify: (jobs: T[]) => Promise<Map<number, { workflow: string; run: number }>>,
) {
  const last = new Map(rows.map((r) => [r.name, result(r)]));
  const mixed = new Set(rows.filter((r) => last.get(r.name) !== result(r)).map((r) => r.name));
  if (!mixed.size) return rows;
  const jobs = rows.filter((r) => mixed.has(r.name) && r.id);
  const runs = await identify(jobs);
  const newest = new Map<string, T>();
  const keep: T[] = [];
  for (const row of rows) {
    const run = row.id && runs.get(row.id);
    if (!run) {
      keep.push(row);
      continue;
    }
    const key = run.workflow + ":" + row.name;
    const prior = newest.get(key);
    const before = prior && runs.get(prior.id!)!;
    if (!before || run.run > before.run || (run.run === before.run && row.id! > prior!.id!))
      newest.set(key, row);
  }
  return [...keep, ...newest.values()];
}
export function combineChecks(rows: Proof[]) {
  const severity = { success: 0, neutral: 1, pending: 2, failure: 3 };
  const names = new Map<string, Proof>();
  for (const row of rows) {
    const previous = names.get(row.name);
    if (!previous || severity[previous.conclusion] < severity[row.conclusion])
      names.set(row.name, row);
  }
  return [...names.values()];
}
export function comparison(files: string[], patches: (string | null)[], review: boolean) {
  const diff = review && patches.length && patches.every(Boolean) ? patches.join("\n") : null;
  return { files, diff: diff && diff.length <= 45000 ? diff : null };
}
