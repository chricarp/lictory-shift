import type { ProjectPolicy as Policy } from "@lictory/shift-contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Failure } from "../lib/api.ts";
import type { Tone } from "../lib/labels.ts";
import { Chip, Time } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Row } from "../ui/rows.tsx";
import { Field, Panel, SettingsForm, TextInput, Toggle } from "../ui/form.tsx";
import { fixReady, inputOf, repairCost } from "./form.ts";
import { useProject } from "./project.tsx";
import { AgentField } from "./repository-fields.tsx";
import { NumberInput } from "./rules.tsx";
import { tryRepair } from "./try-repair.ts";

type Draft = Pick<Policy, "repairDefaultBranch" | "rerunDefaultBranch" | "maxFollowUps"> & {
  /** Which label starts a job, and for which agent. Null: the project's own. */
  issues: boolean;
  labels: { name: string; agent: string | null }[];
  pulls: boolean;
  repairLabel: string;
};

/** What starts work here when something happens on the code host. */
export function Starts() {
  const { project, managed, save } = useProject();
  const { policy } = project;
  return (
    <SettingsForm<Draft>
      value={{
        repairDefaultBranch: policy.repairDefaultBranch,
        rerunDefaultBranch: policy.rerunDefaultBranch,
        maxFollowUps: policy.maxFollowUps,
        issues: policy.intake.enabled,
        labels: policy.intake.labels.map((name) => ({
          name,
          agent: policy.intake.agents?.[name] ?? null,
        })),
        pulls: policy.repairLabel !== null,
        repairLabel: policy.repairLabel ?? "",
      }}
      save={async ({ issues, labels, pulls, repairLabel, ...rest }) => {
        const named = labels.flatMap((l) => (l.name.trim() ? [{ ...l, name: l.name.trim() }] : []));
        if (issues && !named.length)
          throw new Failure("invalid", "Add an issue label or turn off starts from issues.");
        if (pulls && !repairLabel.trim())
          throw new Failure("invalid", "Add a pull request label or turn off its repairs.");
        await save({
          ...inputOf(project),
          policy: {
            ...policy,
            ...rest,
            repairLabel: pulls ? repairLabel.trim() : null,
            intake: {
              enabled: issues,
              labels: [...new Set(named.map((l) => l.name))],
              agents: Object.fromEntries(
                named.flatMap((l) => (l.agent ? [[l.name, l.agent]] : [])),
              ),
            },
          },
        });
      }}
      readOnly={!managed}
    >
      {(draft, change) => (
        <>
          <Panel title="Default branch" action={<TryIt />}>
            <div className="space-y-4 p-4">
              {project.hostProblem && (
                <p className="text-muted-foreground">{project.hostProblem}</p>
              )}
              <Toggle
                label={fixReady(project.repository.defaultBranch)}
                hint={repairCost}
                checked={draft.repairDefaultBranch}
                onChange={(repairDefaultBranch) => change({ repairDefaultBranch })}
              />
              {draft.repairDefaultBranch && (
                <Toggle
                  label="First run what failed once more"
                  hint="Never a workflow that may deploy or publish."
                  checked={draft.rerunDefaultBranch}
                  onChange={(rerunDefaultBranch) => change({ rerunDefaultBranch })}
                />
              )}
            </div>
            {policy.repairDefaultBranch && <Runs runs={project.runs} />}
          </Panel>
          <Panel title="Changes, issues and pull requests">
            <div className="space-y-4 p-4">
              <Toggle
                label="Repair the change when checks fail or a reviewer asks for changes"
                checked={draft.maxFollowUps > 0}
                onChange={(on) => change({ maxFollowUps: on ? 3 : 0 })}
              />
              {draft.maxFollowUps > 0 && (
                <Field label="Repairs per job">
                  {(wiring) => (
                    <NumberInput
                      wiring={wiring}
                      min={1}
                      max={10}
                      value={draft.maxFollowUps}
                      onChange={(maxFollowUps) => change({ maxFollowUps })}
                    />
                  )}
                </Field>
              )}
              <Toggle
                label="Start jobs from labeled issues"
                checked={draft.issues}
                onChange={(issues) =>
                  change({
                    issues,
                    labels:
                      issues && !draft.labels.length ? [{ name: "", agent: null }] : draft.labels,
                  })
                }
              />
              {draft.issues && (
                <Labels
                  projectId={project.id}
                  value={draft.labels}
                  onChange={(labels) => change({ labels })}
                />
              )}
              <Toggle
                label="Repair labeled pull requests"
                hint="The agent adds commits to the branch until the checks pass."
                checked={draft.pulls}
                onChange={(pulls) => change({ pulls })}
              />
              {draft.pulls && (
                <Field label="Pull request label">
                  {(wiring) => (
                    <TextInput
                      wiring={wiring}
                      placeholder="repair"
                      maxLength={100}
                      value={draft.repairLabel}
                      onChange={(e) => change({ repairLabel: e.target.value })}
                    />
                  )}
                </Field>
              )}
            </div>
          </Panel>
        </>
      )}
    </SettingsForm>
  );
}

function TryIt() {
  const { project } = useProject();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  if (
    !project.repository.connectionId ||
    project.archived ||
    !project.capabilities.includes("startJob")
  )
    return null;
  return (
    <Button
      size="sm"
      busy={busy}
      onClick={async () => {
        setBusy(true);
        await tryRepair(project.id, (jobId) => navigate({ to: "/jobs/$jobId", params: { jobId } }));
        setBusy(false);
      }}
    >
      Try it on the last red run
    </Button>
  );
}

type Run = ReturnType<typeof useProject>["project"]["runs"][number];
const stateOf = ({ state, reason, canceled }: Run): { label: string; tone?: Tone } => {
  if (canceled) return { label: "Canceled", tone: "attention" };
  switch (state) {
    case "passed":
      return { label: "Passed", tone: "success" };
    case "flaky":
      return { label: "Flaky", tone: "attention" };
    case "rerunning":
      return { label: "Running again", tone: "info" };
    case "repairing":
      return { label: "Failed", tone: "danger" };
    case "outside":
      return {
        label: reason
          ? reason[0]!.toUpperCase() + reason.slice(1).replaceAll("_", " ")
          : "Broken elsewhere",
        tone: "danger",
      };
  }
};
/** How the default branch stands, one row per workflow. */
const Runs = ({ runs }: { runs: Run[] }) =>
  runs.length > 0 && (
    <ul className="border-t">
      {runs.map((run) => {
        const { label, tone } = stateOf(run);
        const [flake] = run.flakes;
        return (
          <Row
            key={run.name + run.url}
            title={
              <a
                href={run.canceled?.url ?? run.url}
                target="_blank"
                rel="noreferrer"
                className="rounded-sm hover:underline"
              >
                {run.name}
              </a>
            }
            meta={
              <>
                {run.failed.length > 0 && <span className="block">{run.failed.join(", ")}</span>}
                {flake && (run.state !== "flaky" || run.flakes.length > 1) && (
                  <span className="block">
                    {run.state !== "flaky" && `Flaky: ${flake.failed.join(", ")} · `}
                    {run.flakes.length > 1 && `${run.flakes.length} times · `}
                    <Time at={flake.at} />
                  </span>
                )}
              </>
            }
          >
            {run.job && (
              <Link
                to="/jobs/$jobId"
                params={{ jobId: run.job.id }}
                className="rounded-sm font-mono text-xs underline underline-offset-3"
              >
                {run.job.name}
              </Link>
            )}
            <Chip {...(tone && { tone })}>{label}</Chip>
          </Row>
        );
      })}
    </ul>
  );

function Labels({
  projectId,
  value,
  onChange,
}: {
  projectId: string;
  value: Draft["labels"];
  onChange: (value: Draft["labels"]) => void;
}) {
  const edit = (i: number, patch: Partial<Draft["labels"][number]>) =>
    onChange(value.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  return (
    <div role="group" aria-label="Issue labels that start a job" className="space-y-2">
      <p className="text-xs font-medium">Issue labels that start a job</p>
      {value.map((label, i) => (
        <div key={i} className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <TextInput
              aria-label={`Label ${i + 1}`}
              placeholder="agent"
              maxLength={100}
              value={label.name}
              onChange={(e) => edit(i, { name: e.target.value })}
            />
          </div>
          <div className="min-w-0 flex-1">
            <AgentField
              projectId={projectId}
              scheduled
              bare
              label={`Agent for label ${i + 1}`}
              none="The project's agent"
              value={label.agent}
              onChange={(agent) => edit(i, { agent })}
            />
          </div>
          <IconButton
            label={`Remove label ${label.name || i + 1}`}
            className="size-9!"
            onClick={() => onChange(value.filter((_, n) => n !== i))}
          >
            <X aria-hidden />
          </IconButton>
        </div>
      ))}
      <Button size="sm" onClick={() => onChange([...value, { name: "", agent: null }])}>
        <Plus aria-hidden />
        Add label
      </Button>
    </div>
  );
}
