import { useQuery } from "@tanstack/react-query";
import { changeSummary } from "../job/change-chip.tsx";
import { queries, useProjects, type JobFilter } from "../lib/queries.ts";

export const LIMIT = 100;
export const active = ["assigned", "running", "waiting"] as const;
export const ended = ["completed", "failed", "canceled"] as const;

/** What waits for this person: requests they may answer and changes they may merge. */
export function useNeedsYou(filter: JobFilter = {}) {
  const { may } = useProjects();
  const requests = useQuery(queries.requests());
  const open = useQuery(
    queries.jobs({ ...filter, states: ended, changes: ["open"], limit: LIMIT }),
  );
  // Requests do not say whose job they belong to.
  const running = useQuery({
    ...queries.jobs({ ...filter, states: active, limit: LIMIT }),
    enabled: filter.mine === true,
  });
  const asked = (requests.data ?? []).filter(
    (r) =>
      may(r.projectId, "answerRequest") &&
      (!filter.projectId || r.projectId === filter.projectId) &&
      (!filter.mine || running.data?.jobs.some((j) => j.id === r.jobId)),
  );
  // A change whose checks still run needs nobody yet.
  const changes = (open.data?.jobs ?? [])
    .filter(
      (j) =>
        j.authority === "shift" &&
        may(j.projectId, "mergeChange") &&
        (j.change.checks !== "pending" || changeSummary(j.change)?.tone === "danger"),
    )
    .toSorted(
      (a, b) => Number(a.change.blockers.length > 0) - Number(b.change.blockers.length > 0),
    );
  return { queries: [requests, open], asked, changes, count: asked.length + changes.length };
}
