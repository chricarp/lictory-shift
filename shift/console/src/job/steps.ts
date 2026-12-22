import { api } from "../lib/api.ts";
import { refreshJob } from "../lib/queries.ts";
import { act } from "../ui/toast.tsx";

export type PlainStep = "hold" | "resume" | "cancel" | "retry" | "interrupt" | "finish";
const done: Record<PlainStep, string> = {
  hold: "On hold",
  resume: "Back in the queue",
  cancel: "Canceled",
  retry: "Back in the queue",
  interrupt: "Interrupting",
  finish: "Finishing",
};
export async function takeStep(id: string, step: PlainStep): Promise<boolean> {
  const worked = await act(
    () => api.jobs[":id"].steps.$post({ param: { id }, json: { step } }),
    done[step],
  );
  await refreshJob(id);
  return worked;
}
