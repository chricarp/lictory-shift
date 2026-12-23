import type { JobDetail } from "@lictory/shift-contracts/api";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { count, cost, duration, visibleText, webLink } from "../lib/format.ts";
import {
  attemptReasonLabel,
  attemptStateLabel,
  sourceLabel,
  type AttemptReason,
} from "../lib/labels.ts";
import { useProjects } from "../lib/queries.ts";
import { Avatar, Time } from "../ui/bits.tsx";

const Fact = ({ name, children }: { name: string; children: ReactNode }) => (
  <div className="flex min-h-7 items-center gap-3">
    <dt className="w-24 shrink-0 text-muted-foreground">{name}</dt>
    <dd className="flex min-w-0 flex-1 items-center gap-2">{children}</dd>
  </div>
);
/** What seldom matters for a decision: where it ran, for whom and what it used. */
export function Details({ job }: { job: JobDetail }) {
  const project = useProjects().byId(job.projectId);
  const { usage, source } = job;
  const from =
    source.kind === "pull"
      ? `${sourceLabel.pull} #${job.change.number}`
      : (source.label ?? sourceLabel[source.kind]);
  return (
    <>
      <dl>
        {project && (
          <Fact name="Project">
            <Link
              to="/"
              search={{ project: project.id }}
              className="truncate rounded-sm hover:underline"
            >
              {project.name}
            </Link>
          </Fact>
        )}
        <Fact name="Agent">
          <span className="truncate">
            {job.agent?.name ?? "Removed"}
            {job.agent?.model && (
              <span className="text-muted-foreground"> · {job.agent.model}</span>
            )}
          </span>
        </Fact>
        {job.machine && (
          <Fact name="Machine">
            <span className="truncate">{job.machine.name}</span>
          </Fact>
        )}
        <Fact name="Started by">
          {job.requestedBy ? (
            <>
              <Avatar name={job.requestedBy.name} />
              <span className="truncate">{job.requestedBy.name}</span>
            </>
          ) : (
            from
          )}
        </Fact>
        {source.kind !== "person" && (
          <Fact name="Source">
            {webLink(source.url) ? (
              <a
                href={webLink(source.url)!}
                target="_blank"
                rel="noopener noreferrer"
                className="truncate hover:underline"
              >
                {visibleText(from)}
              </a>
            ) : (
              visibleText(from)
            )}
            {source.kind === "pull" && (
              <span className="shrink-0 text-muted-foreground">made by people</span>
            )}
          </Fact>
        )}
        <Fact name="Created">
          <Time at={job.createdAt} />
        </Fact>
        <Fact name="Cost">{cost(usage.costMicroUsd)}</Fact>
        <Fact name="Tokens">
          <span className="tabular-nums">
            {count(usage.inputTokens)} in, {count(usage.outputTokens)} out
          </span>
        </Fact>
      </dl>
      {job.attempts.length > 0 && (
        <section className="mt-4 border-t pt-3">
          <h3 className="mb-2 text-xs font-semibold text-muted-foreground">Attempts</h3>
          <ol className="space-y-2.5">
            {job.attempts.toReversed().map((a) => (
              <li key={a.id} className="flex gap-2.5">
                <span className="w-4 shrink-0 text-right text-muted-foreground tabular-nums">
                  {a.generation}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex gap-2">
                    <span className="min-w-0 flex-1 truncate">
                      {attemptReasonLabel[a.reason as AttemptReason] ?? a.reason}
                      <span className="text-muted-foreground"> · {a.machine}</span>
                    </span>
                    {a.startedAt && a.endedAt && (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {duration(Date.parse(a.endedAt) - Date.parse(a.startedAt))}
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {a.state === "completed" && ["none", "unchanged"].includes(a.publication ?? "")
                      ? "No changes"
                      : (attemptStateLabel[a.state as keyof typeof attemptStateLabel] ?? a.state)}
                    {a.error && <span className="wrap-anywhere"> · {visibleText(a.error)}</span>}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}
