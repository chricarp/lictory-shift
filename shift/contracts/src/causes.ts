import { z } from "zod";

/** Why an attempt ended before its work was done. */
export const causes = [
  /** The agent gave up, or did what cannot be published. */
  "agent",
  /** What a person has to correct: a base branch, a setup command, a profile. */
  "setup",
  "provider",
  "rate_limit",
  "budget",
  "host",
  "node",
  "hub",
  "memory",
  "time_limit",
] as const;
export type Cause = (typeof causes)[number];

/** These pass without the job changing: it is saved, waits and goes on by itself. They never count as a loss. */
export const passingCauses = [
  "provider",
  "rate_limit",
  "budget",
  "host",
  "node",
  "hub",
] as const satisfies readonly Cause[];
export const passes = (cause: Cause) => (passingCauses as readonly Cause[]).includes(cause);

export const waitsOn = [
  ...causes,
  "person",
  "slot",
  "machine",
  "project_limit",
  "paused",
  "held",
] as const;
/** What a job that does not run waits for. JSON: it is stored with the job and sent as it is. */
export const waitView = z.object({
  on: z.enum(waitsOn),
  text: z.string(),
  /** When it goes on or looks again, if anyone knows. ISO time. */
  until: z.string().optional(),
  /** Since when. ISO time. */
  since: z.string().optional(),
  /** The model or code host connection it waits for. */
  connectionId: z.string().optional(),
});
export type Wait = z.infer<typeof waitView>;
