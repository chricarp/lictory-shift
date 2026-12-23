import type { ProjectInput, ProjectPolicy as Policy } from "@lictory/shift-contracts";
import { Plus, X } from "lucide-react";
import { Failure } from "../lib/api.ts";
import { mergeOptions } from "../lib/labels.ts";
import { Column } from "../shell/page.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import {
  Checks,
  Field,
  flip,
  lines,
  Panel,
  SettingsForm,
  TextArea,
  TextInput,
  Toggle,
} from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Problem } from "../ui/states.tsx";
import { inputOf } from "./form.ts";
import { Hosts } from "./hosts-field.tsx";
import { hostProblem } from "./hosts.ts";
import { useProject } from "./project.tsx";
import { AgentField } from "./repository-fields.tsx";

type Draft = Omit<Policy, "requiredChecks" | "protectedPaths" | "intake" | "allowedHosts"> & {
  checks: string;
  paths: string;
  /** Which label starts a job, and for which agent. Null: the project's own. */
  issues: boolean;
  labels: { name: string; agent: string | null }[];
  instructions: string;
  defaultAgentId: string | null;
  /** Null: no list of its own. */
  hosts: string | null;
};
const draftOf = ({
  policy: { requiredChecks, protectedPaths, intake, allowedHosts, ...rest },
  instructions,
  defaultAgentId,
}: Pick<ProjectInput, "policy" | "instructions" | "defaultAgentId">): Draft => ({
  ...rest,
  instructions,
  defaultAgentId,
  checks: requiredChecks.join("\n"),
  paths: protectedPaths.join("\n"),
  issues: intake.enabled,
  labels: intake.labels.map((name) => ({ name, agent: intake.agents?.[name] ?? null })),
  hosts: allowedHosts && allowedHosts.join("\n"),
});
const inputFrom = ({
  checks,
  paths,
  labels,
  hosts,
  instructions,
  defaultAgentId,
  ...rest
}: Draft): Pick<ProjectInput, "policy" | "instructions" | "defaultAgentId"> => ({
  instructions,
  defaultAgentId,
  policy: policyOf({ checks, paths, labels, hosts, ...rest }),
});
const policyOf = ({
  issues,
  checks,
  paths,
  labels,
  hosts,
  ...rest
}: Omit<Draft, "instructions" | "defaultAgentId">): Policy => ({
  ...rest,
  requiredChecks: lines(checks),
  protectedPaths: lines(paths),
  intake: {
    enabled: issues,
    labels: [...new Set(labels.map((l) => l.name.trim()).filter(Boolean))],
    agents: Object.fromEntries(
      labels.flatMap((l) => (l.name.trim() && l.agent ? [[l.name.trim(), l.agent]] : [])),
    ),
  },
  allowedHosts: hosts === null ? null : lines(hosts),
});

export function ProjectRules() {
  const { project, managed, save } = useProject();
  const lictory = project.managedBy === "lictory";
  /** What holds here although the project does not say so itself. */
  const fixed = project.effectivePolicy;
  const extra = (all: readonly string[], own: string) =>
    all.filter((one) => !lines(own).includes(one));
  const allowed = project.modelConnections.map(({ id, name }) => ({ id, label: name }));
  const names = (ids: readonly string[]) =>
    allowed
      .filter((c) => ids.includes(c.id))
      .map((c) => c.label)
      .join(", ") || "none";
  return (
    <Column>
      {lictory && (
        <p className="rounded-xl bg-muted px-4 py-3">
          Lictory decides who merges here.
          {(fixed.requiredChecks.length > 0 || fixed.protectedPaths.length > 0) &&
            " Required checks and protected paths do not apply there: set them on the code host."}
        </p>
      )}
      <SettingsForm
        value={draftOf(project)}
        save={async (draft) => {
          const problem = draft.hosts && hostProblem(draft.hosts);
          if (draft.issues && !draft.labels.some((l) => l.name.trim()))
            throw new Failure("invalid", "Add an issue label or turn off starts from issues.");
          if (problem) throw new Failure("invalid", problem);
          await save({ ...inputOf(project), ...inputFrom(draft) });
        }}
        readOnly={!managed}
      >
        {(draft, change) => (
          <>
            <Panel title="Agent">
              <div className="space-y-4 p-4">
                {!lictory && (
                  <AgentField
                    projectId={project.id}
                    label="Agent for jobs here"
                    none="Asked for each job"
                    value={draft.defaultAgentId}
                    onChange={(defaultAgentId) => change({ defaultAgentId })}
                  />
                )}
                <Field label="Instructions" optional hint="Every job starts with these.">
                  {(wiring) => (
                    <TextArea
                      wiring={wiring}
                      rows={5}
                      maxLength={20_000}
                      value={draft.instructions}
                      onChange={(e) => change({ instructions: e.target.value })}
                    />
                  )}
                </Field>
              </div>
            </Panel>
            {!lictory && (
              <>
                <Panel title="Automatic starts">
                  <div className="space-y-4 p-4">
                    {project.repository.connectionId ? (
                      <>
                        <Toggle
                          label="Start one repair job when the default branch fails and stop it when the pipeline passes"
                          checked={draft.repairDefaultBranch}
                          onChange={(repairDefaultBranch) => change({ repairDefaultBranch })}
                        />
                        <Toggle
                          label="Start jobs from labeled issues"
                          checked={draft.issues}
                          onChange={(issues) =>
                            change({
                              issues,
                              labels:
                                issues && !draft.labels.length
                                  ? [{ name: "", agent: null }]
                                  : draft.labels,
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
                      </>
                    ) : (
                      <p>Connect a code host to start jobs from issue labels.</p>
                    )}
                    {project.repository.connectionId && (
                      <Toggle
                        label="Repair the change when checks fail or a reviewer asks for changes"
                        checked={draft.maxFollowUps > 0}
                        onChange={(on) => change({ maxFollowUps: on ? 3 : 0 })}
                      />
                    )}
                    {project.repository.connectionId && draft.maxFollowUps > 0 && (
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
                  </div>
                </Panel>
                <Panel title="Before a merge">
                  <div className="space-y-4 p-4">
                    <Field
                      label="Required checks"
                      hint={
                        <>
                          Exact names on the code host, one per line.
                          <Also names={extra(fixed.requiredChecks, draft.checks)} />
                        </>
                      }
                    >
                      {(wiring) => (
                        <TextArea
                          wiring={wiring}
                          rows={3}
                          spellCheck={false}
                          className="font-mono text-xs!"
                          placeholder="test"
                          value={draft.checks}
                          onChange={(e) => change({ checks: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field
                      label="Who merges?"
                      hint={
                        fixed.mergeBy !== project.policy.mergeBy
                          ? "The organization requires " +
                            mergeOptions
                              .find((o) => o.value === fixed.mergeBy)!
                              .label.toLowerCase() +
                            "."
                          : draft.mergeBy === "second"
                            ? "Only someone who did not start or steer the job can approve and merge."
                            : null
                      }
                    >
                      {({ id }) => (
                        <Select
                          id={id}
                          disabled={!managed}
                          value={draft.mergeBy}
                          onChange={(mergeBy) => change({ mergeBy })}
                          options={mergeOptions}
                        />
                      )}
                    </Field>
                    {draft.mergeBy === "shift" &&
                      !lines(draft.checks).length &&
                      !extra(fixed.requiredChecks, draft.checks).length && (
                        <Problem>Require at least one check for Shift to merge.</Problem>
                      )}
                    <AgentField
                      projectId={project.id}
                      scheduled
                      label="Reviewing agent"
                      none="None"
                      value={draft.reviewAgentId}
                      onChange={(reviewAgentId) => change({ reviewAgentId })}
                    />
                    <Field
                      label="Protected paths"
                      hint={
                        <>
                          Changes here always need a person. One glob per line.
                          <Also names={extra(fixed.protectedPaths, draft.paths)} />
                        </>
                      }
                    >
                      {(wiring) => (
                        <TextArea
                          wiring={wiring}
                          rows={3}
                          spellCheck={false}
                          className="font-mono text-xs!"
                          value={draft.paths}
                          onChange={(e) => change({ paths: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label="Merge method">
                      {({ id }) => (
                        <Select
                          id={id}
                          disabled={!managed}
                          value={draft.mergeMethod}
                          onChange={(mergeMethod) => change({ mergeMethod })}
                          options={[
                            { value: "merge", label: "Merge commit" },
                            { value: "squash", label: "Squash" },
                            { value: "rebase", label: "Rebase" },
                          ]}
                        />
                      )}
                    </Field>
                  </div>
                </Panel>
              </>
            )}
            <Panel title="Where code may go">
              <div className="space-y-4 p-4">
                <Toggle
                  label="Only chosen model connections"
                  hint={
                    fixed.modelConnections && !project.policy.modelConnections
                      ? `The organization allows ${names(fixed.modelConnections)}.`
                      : null
                  }
                  checked={draft.modelConnections !== null}
                  disabled={!managed}
                  onChange={(only) =>
                    change({ modelConnections: only ? allowed.map((c) => c.id) : null })
                  }
                />
                {draft.modelConnections && (
                  <Checks
                    legend="Model connections"
                    options={allowed}
                    chosen={draft.modelConnections}
                    onChange={(id, on) =>
                      change({ modelConnections: flip(draft.modelConnections!, id, on) })
                    }
                  />
                )}
                {!lictory && (
                  <Toggle
                    label="People may use their own subscriptions and keys"
                    hint={
                      project.policy.personalConnections && !fixed.personalConnections
                        ? "Turned off for the organization."
                        : "Only for jobs they start themselves."
                    }
                    checked={draft.personalConnections}
                    disabled={!managed}
                    onChange={(personalConnections) => change({ personalConnections })}
                  />
                )}
                <Toggle
                  label="Only chosen hosts"
                  hint={
                    draft.hosts === null
                      ? fixed.allowedHosts && !project.policy.allowedHosts
                        ? `The organization allows ${fixed.allowedHosts.join(", ") || "none"}.`
                        : "Jobs reach what their machine allows."
                      : null
                  }
                  checked={draft.hosts !== null}
                  disabled={!managed}
                  onChange={(only) => change({ hosts: only ? "registries" : null })}
                />
                {draft.hosts !== null && (
                  <Hosts value={draft.hosts} onChange={(hosts) => change({ hosts })} />
                )}
              </div>
            </Panel>
            <Panel title="Limits">
              <div className="grid gap-4 p-4 sm:grid-cols-2">
                <Field label="Jobs at once">
                  {(wiring) => (
                    <NumberInput
                      wiring={wiring}
                      min={1}
                      max={100}
                      value={draft.maxConcurrentJobs}
                      onChange={(maxConcurrentJobs) => change({ maxConcurrentJobs })}
                    />
                  )}
                </Field>
              </div>
            </Panel>
          </>
        )}
      </SettingsForm>
    </Column>
  );
}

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

const Also = ({ names }: { names: readonly string[] }) =>
  names.length > 0 && (
    <span className="block">
      The organization adds <code className="font-mono">{names.join(", ")}</code>.
    </span>
  );
function NumberInput({
  value,
  onChange,
  ...props
}: {
  wiring: Parameters<typeof TextInput>[0]["wiring"];
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
}) {
  return (
    <TextInput
      {...props}
      type="number"
      required
      inputMode="numeric"
      value={Number.isNaN(value) ? "" : value}
      onChange={(e) => onChange(e.target.valueAsNumber)}
    />
  );
}
