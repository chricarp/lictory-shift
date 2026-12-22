import { api, read } from "../lib/api.ts";
import { refreshJob } from "../lib/queries.ts";
import { act } from "../ui/toast.tsx";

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
  return worked;
}
export const takeStep = (id: string, step: PlainStep) =>
  tell(id, () => read(api.jobs[":id"].steps.$post({ param: { id }, json: { step } })), done[step]);
export const keep = (id: string) =>
  tell(id, () => read(api.jobs[":id"].keep.$post({ param: { id } })), "Kept");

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
