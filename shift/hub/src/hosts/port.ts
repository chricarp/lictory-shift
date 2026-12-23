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
  baseSha?: string;
  update?: "conflict" | "behind" | "checking";
};
export type Issue = { number: number; url: string; title: string; body: string; labels: string[] };
export type Repository = {
  fullName: string;
  cloneUrl: string;
  defaultBranch: string;
  /** False: this credential may read it, not push to it. */
  canPush: boolean;
};
export type Method = ProjectPolicy["mergeMethod"];
export type Pipeline = {
  workflow: string;
  id: number;
  revision: number;
  head: string;
  url: string;
  failed: boolean;
};
export type Host = {
  /** Finished runs of this branch, the newest first. */
  pipelines(branch: string): Promise<Pipeline[]>;
  /** Finds the open pull of this branch, or the one that carries `head`. Names are reused; commits are not. */
  findOrCreate(
    branch: string,
    base: string,
    title: string,
    body: string,
    head: string,
    replaceClosed?: boolean,
  ): Promise<number>;
  read(number: number, branch: string, base: string): Promise<Pull>;
  /** The commit a branch is on. A host tells its pull request a few seconds later. */
  head(branch: string): Promise<string>;
  checks(head: string): Promise<Proof[]>;
  reviews(number: number, head: string): Promise<Proof[]>;
  compare(
    number: number,
    head: string,
    review: boolean,
  ): Promise<{ files: string[]; diff: string | null }>;
  inQueue?(): Promise<boolean>;
  merge(number: number, head: string, method: Method): Promise<void | "queued">;
  status(head: string, passed: boolean, url: string): Promise<void>;
  issues(label: string): Promise<Issue[]>;
  openIssueLabels(number: number): Promise<string[]>;
  /** The person who applied the label that is on the issue now. Null for a bot. */
  labeler(number: number, label: string): Promise<{ user: string; at: string } | null>;
  /** Who changed the issue's text since then, bots included. */
  editors(number: number, since: string): Promise<string[]>;
  canWrite(user: string): Promise<boolean>;
  comment(number: number, body: string, marker: string): Promise<void>;
};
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
