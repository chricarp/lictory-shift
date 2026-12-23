import type { ProjectInput, ProjectPolicy as Policy } from "@lictory/shift-contracts";
import { Failure } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import { mergeOptions } from "../lib/labels.ts";
import { Column } from "../shell/page.tsx";
import {
  Checks,
  Field,
  flip,
  lines,
  More,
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

type Draft = Pick<
  Policy,
  | "mergeBy"
  | "mergeMethod"
  | "reviewAgentId"
  | "maxConcurrentJobs"
  | "modelConnections"
  | "personalConnections"
> &
  Pick<ProjectInput, "instructions" | "defaultAgentId"> & {
    checks: string;
    paths: string;
    /** Null: no list of its own. */
    hosts: string | null;
  };

const methods = [
  { value: "merge", label: "Merge commit" },
  { value: "squash", label: "Squash" },
  { value: "rebase", label: "Rebase" },
] as const;

export function ProjectRules() {
  const { project, managed, save } = useProject();
  const lictory = project.managedBy === "lictory";
  /** Without a code host nothing here is merged. */
  const merges = !lictory && project.repository.connectionId !== null;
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
  const { policy } = project;
  const value: Draft = {
    instructions: project.instructions,
    defaultAgentId: project.defaultAgentId,
    mergeBy: policy.mergeBy,
    mergeMethod: policy.mergeMethod,
    reviewAgentId: policy.reviewAgentId,
    maxConcurrentJobs: policy.maxConcurrentJobs,
    modelConnections: policy.modelConnections,
    personalConnections: policy.personalConnections,
    checks: policy.requiredChecks.join("\n"),
    paths: policy.protectedPaths.join("\n"),
    hosts: policy.allowedHosts && policy.allowedHosts.join("\n"),
  };
  const reach = (draft: Draft) => {
    const models = draft.modelConnections ?? fixed.modelConnections;
    const hosts = draft.hosts === null ? fixed.allowedHosts : lines(draft.hosts);
    return `${models ? `Models from ${names(models)}` : "Any model connection"} · ${
      hosts ? plural(hosts.length, "chosen host") : "any host its machine allows"
    }`;
  };
  return (
    <Column>
      {lictory && (
        <p className="rounded-xl bg-muted px-4 py-3">
          Lictory merges here, by its own rules and Shift&rsquo;s rules for every project.
        </p>
      )}
      <SettingsForm
        value={value}
        save={async ({ checks, paths, hosts, instructions, defaultAgentId, ...rest }) => {
          const problem = hosts && hostProblem(hosts);
          if (problem) throw new Failure("invalid", problem);
          await save({
            ...inputOf(project),
            instructions,
            defaultAgentId,
            policy: {
              ...project.policy,
              ...rest,
              requiredChecks: lines(checks),
              protectedPaths: lines(paths),
              allowedHosts: hosts === null ? null : lines(hosts),
            },
          });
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
            {merges && (
              <>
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
                      {...(project.hostProblem && { hint: project.hostProblem })}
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
                  </div>
                </Panel>
              </>
            )}
            <Panel>
              <div className="space-y-3 p-4">
                <More label="Where code may go" said={reach(draft)}>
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
                </More>
                <More
                  label={merges ? "Merge method and jobs at once" : "Jobs at once"}
                  said={[
                    merges && methods.find((m) => m.value === draft.mergeMethod)!.label,
                    `${plural(draft.maxConcurrentJobs, "job")} at once`,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                >
                  {merges && (
                    <Field label="Merge method">
                      {({ id }) => (
                        <Select
                          id={id}
                          disabled={!managed}
                          value={draft.mergeMethod}
                          onChange={(mergeMethod) => change({ mergeMethod })}
                          options={methods}
                        />
                      )}
                    </Field>
                  )}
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
                </More>
              </div>
            </Panel>
          </>
        )}
      </SettingsForm>
    </Column>
  );
}

const Also = ({ names }: { names: readonly string[] }) =>
  names.length > 0 && (
    <span className="block">
      The organization adds <code className="font-mono">{names.join(", ")}</code>.
    </span>
  );
export function NumberInput({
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
