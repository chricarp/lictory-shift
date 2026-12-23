import { api, read } from "../lib/api.ts";
import { refocus } from "../lib/focus.ts";
import { refreshJob } from "../lib/queries.ts";
import { act } from "../ui/toast.tsx";
import type { Mode } from "./composer.tsx";

export type PlainStep = "hold" | "resume" | "cancel" | "retry" | "interrupt" | "finish" | "publish";
const done: Record<PlainStep, string> = {
  hold: "On hold",
  resume: "Back in the queue",
  cancel: "Canceled",
  retry: "Back in the queue",
  interrupt: "Interrupting",
  finish: "Finishing",
  publish: "Publishing",
};
/** Does it, says how it went and shows what became of the job. */
async function tell(id: string, run: () => Promise<unknown>, said: string) {
  const worked = await act(run, said);
  await refreshJob(id);
  // The button that did it is gone once the page shows what became of the job.
  requestAnimationFrame(refocus);
  return worked;
}
export const takeStep = (id: string, step: PlainStep) =>
  tell(id, () => read(api.jobs[":id"].steps.$post({ param: { id }, json: { step } })), done[step]);
/** Throws when refused: the form stays open. */
export async function rename(id: string, title: string) {
  await read(api.jobs[":id"].title.$put({ param: { id }, json: { title } }));
  await refreshJob(id);
}
export const runNext = (id: string, next: boolean) =>
  tell(
    id,
    () => read(api.jobs[":id"]["run-next"].$put({ param: { id }, json: { next } })),
    next ? "Runs next when a machine is available" : "Back in queue order",
  );
/** Kept open, a job waits for more messages after its turn. Otherwise it ends by itself. */
export const keepOpen = (id: string, open: boolean) =>
  tell(
    id,
    () => read(api.jobs[":id"]["keep-open"].$put({ param: { id }, json: { open } })),
    open ? "Stays open until you finish it" : "Ends by itself again",
  );
export type Otherwise = { agentId: string | null; baseBranch: string | null };
/** Says something to the agent, whatever that does to the job now. */
export async function say(
  id: string,
  mode: Mode,
  message: string,
  otherwise?: Otherwise,
  draft?: object,
) {
  // Send back or Try again may have become Send while its reply was in flight.
  const pending = draft && sending.get(draft);
  const key = pending?.message === message ? pending.key : crypto.randomUUID();
  if (draft) sending.set(draft, { message, key });
  const once = { headers: { "idempotency-key": key } };
  const to = api.jobs[":id"];
  const sent = await read(
    mode === "retry"
      ? to.retry.$post({ param: { id }, json: { message: message || null, ...otherwise } }, once)
      : to.messages.$post({ param: { id }, json: { text: message } }, once),
  );
  if (draft) sending.delete(draft);
  return sent;
}
const sending = new WeakMap<object, { message: string; key: string }>();
export const sayAgain = (id: string, mode: Mode, message: string) =>
  tell(id, () => say(id, mode, message), "Sent again");

/** About one commit, so nobody decides about work they have not seen. */
const decisions = {
  approve: "Approved",
  "withdraw-approval": "Approval withdrawn",
  "rerun-review": "The agent reviews again",
} as const;
export const decide = (id: string, decision: keyof typeof decisions, headSha: string) =>
  tell(
    id,
    () => read(api.jobs[":id"][decision].$post({ param: { id }, json: { headSha } })),
    decisions[decision],
  );
