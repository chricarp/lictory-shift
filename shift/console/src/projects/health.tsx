import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cost, plural } from "../lib/format.ts";
import { queries } from "../lib/queries.ts";
import { lastDays } from "../settings/usage-days.ts";

/** What would keep a job here from starting or merging, and what a month of work came to. */
export function Health({ projectId }: { projectId: string }) {
  const { data: project } = useQuery(queries.project(projectId));
  const { data: agents } = useQuery(queries.agents(false));
  const { data: got } = useQuery(queries.outcomes({ ...lastDays(30), projectId }));
  if (!project) return <div className="h-11" />;
  const managed = project.capabilities.includes("manageProject");
  const agent = agents?.find((a) => a.id === project.defaultAgentId);
  const month = got?.projects[0];
  const wrong = [
    managed &&
      project.managedBy === "shift" &&
      agents &&
      !agent &&
      ({ text: "No agent is chosen for jobs here.", to: "rules" } as const),
    agent?.problem && ({ text: `${agent.name}: ${agent.problem}`, to: "rules" } as const),
    managed &&
      project.managedBy === "shift" &&
      project.effectivePolicy.mergeBy === "shift" &&
      !project.effectivePolicy.requiredChecks.length &&
      ({ text: "Require at least one check for Shift to merge.", to: "rules" } as const),
  ].filter((w) => !!w);
  return (
    <div className="space-y-2 px-4 pt-3 md:px-5">
      {wrong.map((w) => (
        <p
          key={w.text}
          className="tone flex items-center gap-3 rounded-md px-3 py-1.5 text-xs [--tone:var(--warning)]"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">{w.text}</span>
          {managed && (
            <Link
              to={`/projects/$projectId/${w.to}`}
              params={{ projectId }}
              className="font-medium underline"
            >
              Open
            </Link>
          )}
        </p>
      ))}
      <p className="text-muted-foreground">
        <span className="font-mono text-xs">{project.repository.fullName}</span>
        {month && month.jobs > 0 && (
          <>
            {" · "}
            {plural(month.merged, "change")} merged from {plural(month.jobs, "job")} in 30 days
            {month.costMicroUsd ? `, ${cost(month.costMicroUsd)}` : ""}
          </>
        )}
      </p>
    </div>
  );
}
