import { jobMachine, passes, type Cause, type Wait } from "@lictory/shift-contracts";
import type { JobRow } from "../domain/jobs.ts";
import type { Eligibility } from "../domain/eligibility.ts";
import type { WorkWait } from "./protocol.ts";

/** A wait that ends within this keeps Lictory's claim. A budget of next month does not. */
const PASSES_MS = 3600_000;
/** A machine that restarts or updates is back before this. */
const MACHINE_MS = 5 * 60_000;
/** So long a machine has to take a job that has not begun. */
const SETTLE_MS = 20_000;

const said = ({ text, until }: Pick<Wait, "text" | "until">): WorkWait => ({
  text: text.slice(0, 400),
  until: until ?? null,
});
const MACHINE: Wait = { on: "machine", text: "No machine takes this job." };

/**
 * Whether a job no machine has goes back to Lictory, and why. Null: it keeps its claim.
 *
 * What passes by itself is waited for as long as it takes, once there is work to go on with. What no
 * one can see the end of goes back: nothing is lost, for the job keeps what it saved and goes on from
 * there when Lictory hands the session out again. A job that has not begun goes back soon either way,
 * so that another runner can have it. `stuckSince` counts only the time without a reason that ends:
 * a machine that restarts after a long outage gets its five minutes too.
 */
export function givesBack(
  row: Pick<JobRow, "state" | "generation" | "wait" | "reason" | "notBefore" | "stateSince">,
  { problem, wait: now }: Eligibility,
  since: Date | null,
  at = new Date(),
): { back: WorkWait | null; stuckSince: Date | null } {
  const back = (wait: Pick<Wait, "text" | "until">) => ({ back: said(wait), stuckSince: since });
  const keeps = { back: null, stuckSince: null };
  if (jobMachine.allows(row.state, "resume"))
    return back({ text: row.wait?.text ?? row.reason ?? "The job is on hold." });
  if (!jobMachine.allows(row.state, "assign")) return keeps;
  if (problem) return back({ text: problem });
  const own = row.notBefore && row.notBefore > at ? row.wait : null;
  const wait = own ?? now ?? MACHINE;
  if (wait.on === "paused") return back(wait);
  if (wait.until && Date.parse(wait.until) - at.getTime() > PASSES_MS) return back(wait);
  if (row.generation === 0)
    return at.getTime() - row.stateSince.getTime() > SETTLE_MS ? back(wait) : keeps;
  if (passes(wait.on as Cause) || wait.until || ["slot", "project_limit"].includes(wait.on))
    return keeps;
  const stuckSince = since ?? at;
  return at.getTime() - stuckSince.getTime() > MACHINE_MS ? back(wait) : { back: null, stuckSince };
}
