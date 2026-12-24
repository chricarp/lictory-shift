import type { JobDetail } from "@lictory/shift-contracts/api";

/** How long its attempts took, without the time in between. */
export const workedMs = (
  attempts: readonly Pick<JobDetail["attempts"][number], "startedAt" | "endedAt">[],
  now: number,
) =>
  attempts.reduce(
    (sum, { startedAt, endedAt }) =>
      startedAt
        ? sum + Math.max(0, (endedAt ? Date.parse(endedAt) : now) - Date.parse(startedAt))
        : sum,
    0,
  );
