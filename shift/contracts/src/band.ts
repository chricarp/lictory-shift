import type { Cause } from "./causes.ts";

// What the machines did lately, as a picture: one bar for each attempt, with the waits in it.

export const barOutcomes = ["running", "merged", "done", "failed", "stopped"] as const;
/** `stopped`: a person or something passing ended it, and the work itself did not fail. */
export type BarOutcome = (typeof barOutcomes)[number];
export type Bar = {
  id: string;
  jobId: string;
  name: string;
  title: string;
  machineId: string;
  from: string;
  /** Null: it still runs. */
  to: string | null;
  outcome: BarOutcome;
  /** Why it did not end with a result. */
  cause: Cause | null;
  /** While it waited for a person, also after it gave its place back. Null: it waits now. */
  waits: { from: string; to: string | null }[];
};
export type Band = {
  from: string;
  to: string;
  machines: { id: string; name: string }[];
  bars: Bar[];
  /** Older bars were left out. */
  more: boolean;
};

/** What a running job does at this moment, and how far its plan is. */
export type Doing = {
  jobId: string;
  words: string;
  what: string | null;
  at: string;
  plan: { done: number; of: number } | null;
};
