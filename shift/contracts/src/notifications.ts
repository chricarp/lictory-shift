import { z } from "zod";

export const events = {
  question: "Needs an answer",
  permission: "Needs permission",
  failed: "Job failed",
  completed: "Job finished",
  change_ready: "Change ready",
  change_blocked: "Change blocked",
  merged: "Change merged",
  pipeline: "Default branch broken outside its code",
  schedule: "Schedule problem",
  machine: "Machine or queue problem",
  connection: "Connection down",
  budget: "Budget at 80% or spent",
  delivery: "Hub disk, backup or delivery problem",
};
export type EventKind = keyof typeof events;
/** What the hub does outside, in a person's words. */
export const deeds: Record<string, string> = {
  "change.publish": "Open or update a pull request",
  "change.merge": "Merge a change",
  "change.refresh": "Read checks and reviews",
  "checkpoint.delete": "Delete a saved branch",
  "host.poll": "Look for news on the code host",
  "issue.comment": "Comment on an issue",
  "issue.poll": "Look for new issues",
  "job.finished": "Finish a job",
  "pull.comment": "Comment on a pull request",
  "pull.refuse": "Refuse a pull request",
};
/** What a channel was told: every alert that still stands, and the incidents whose end it will hear of. */
export type Seen = { keys: string[]; open: Record<string, { name: string; link: string }> };
/** What a new channel tells: whatever waits for a person, and whatever stops the work of many. */
export const usual: EventKind[] = (Object.keys(events) as EventKind[]).filter(
  (kind) => !["completed", "merged"].includes(kind),
);
export const methods = {
  push: "Push",
  email: "Email",
  webhook: "Signed webhook",
  slack: "Slack",
  teams: "Teams",
};
export type Method = keyof typeof methods;
const clock = z.iso.time({ precision: -1 });
export const preferences = z.object({
  mine: z.boolean(),
  kinds: z.array(z.enum(Object.keys(events) as EventKind[])).max(20),
  zone: z
    .string()
    .max(80)
    .refine((zone) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions();
        return true;
      } catch {
        return false;
      }
    }, "Choose a time zone."),
  quiet: z.object({ start: clock, end: clock }).nullable(),
  report: clock.nullable(),
});
export type Preferences = z.infer<typeof preferences>;
const https = z.url({ protocol: /^https$/ }).max(4096);
export const receiver = z.discriminatedUnion("method", [
  z.object({ method: z.literal("email") }),
  z.object({
    method: z.literal("push"),
    endpoint: https,
    keys: z.object({ p256dh: z.base64url().length(87), auth: z.base64url().length(22) }),
  }),
  z.object({
    method: z.enum(["slack", "teams"]),
    url: https,
    projectId: z.string().min(1).nullable(),
  }),
  z.object({
    method: z.literal("webhook"),
    url: https,
    projectId: z.string().min(1).nullable(),
    secret: z.string().min(24).max(512),
  }),
]);
export type Receiver = z.infer<typeof receiver>;
