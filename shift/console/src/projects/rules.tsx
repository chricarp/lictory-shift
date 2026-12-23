import type {
  AutonomyLevel,
  ProjectInput,
  ProjectPolicy as Policy,
} from "@lictory/shift-contracts";
import { Plus, X } from "lucide-react";
import { useId } from "react";
import { Failure } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { autonomyLabel, autonomyMeaning } from "../lib/labels.ts";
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
import { ProfileField } from "./repository-fields.tsx";

type Draft = Omit<Policy, "requiredChecks" | "protectedPaths" | "intake" | "allowedHosts"> & {
  checks: string;
  paths: string;
  /** Which label starts a job, and for which agent. Null: the project's own. */
  labels: { name: string; agent: string | null }[];
  instructions: string;
  defaultProfileId: string | null;
  /** Null: no list of its own. */
  hosts: string | null;
};
const draftOf = ({
  policy: { requiredChecks, protectedPaths, intake, allowedHosts, ...rest },
  instructions,
  defaultProfileId,
}: Pick<ProjectInput, "policy" | "instructions" | "defaultProfileId">): Draft => ({
  ...rest,
  instructions,
  defaultProfileId,
  checks: requiredChecks.join("\n"),
  paths: protectedPaths.join("\n"),
  labels: intake.labels.map((name) => ({ name, agent: intake.agents?.[name] ?? null })),
  hosts: allowedHosts && allowedHosts.join("\n"),
});
const inputFrom = ({
  checks,
  paths,
  labels,
  hosts,
  instructions,
  defaultProfileId,
  ...rest
}: Draft): Pick<ProjectInput, "policy" | "instructions" | "defaultProfileId"> => ({
  instructions,
  defaultProfileId,
  policy: policyOf({ checks, paths, labels, hosts, ...rest }),
});
const policyOf = ({
  checks,
  paths,
  labels,
  hosts,
  ...rest
}: Omit<Draft, "instructions" | "defaultProfileId">): Policy => ({
  ...rest,
  requiredChecks: lines(checks),
  protectedPaths: lines(paths),
  intake: {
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
  const floor = {
    requireHumanReview: fixed.requireHumanReview && !project.policy.requireHumanReview,
    fourEyes: fixed.fourEyes === true && project.policy.fourEyes !== true,
  };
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
          Lictory decides about autonomy and merges here.
          {(fixed.requireHumanReview || fixed.fourEyes) &&
            " It keeps the organization's rules for approval and four eyes."}
          {(fixed.requiredChecks.length > 0 || fixed.protectedPaths.length > 0) &&
            " Required checks and protected paths do not apply there: set them on the code host."}
        </p>
      )}
      <SettingsForm
        value={draftOf(project)}
        save={async (draft) => {
          const problem = draft.hosts && hostProblem(draft.hosts);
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
                  <ProfileField
                    label="Agent for jobs here"
                    none="Asked for each job"
                    value={draft.defaultProfileId}
                    onChange={(defaultProfileId) => change({ defaultProfileId })}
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
                <Panel title="Autonomy">
                  <Autonomy
                    value={draft.autonomy}
                    onChange={(autonomy) => change({ autonomy })}
                    disabled={!managed}
                  />
                  {draft.autonomy === "autopilot" && !lines(draft.checks).length && (
                    <Problem className="border-t px-4 py-3">
                      Autopilot merges nothing until a check is required.
                    </Problem>
                  )}
                  {draft.autonomy !== "assist" && (
                    <div className="border-t p-4">
                      <Labels value={draft.labels} onChange={(labels) => change({ labels })} />
                    </div>
                  )}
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
                    <Toggle
                      label="Require a person's approval"
                      hint={floor.requireHumanReview ? byOrganization : null}
                      checked={draft.requireHumanReview || floor.requireHumanReview}
                      disabled={!managed || floor.requireHumanReview}
                      onChange={(requireHumanReview) => change({ requireHumanReview })}
                    />
                    <Field
                      label="Approval by someone other than the job's author"
                      hint={floor.fourEyes ? byOrganization : null}
                    >
                      {({ id }) => (
                        <Select
                          id={id}
                          disabled={!managed || floor.fourEyes}
                          value={floor.fourEyes ? "always" : eyesOf(draft.fourEyes)}
                          onChange={(eyes) => change({ fourEyes: eyesValue[eyes] })}
                          options={eyesOptions}
                        />
                      )}
                    </Field>
                    <ProfileField
                      label="Reviewing agent"
                      none="None"
                      value={draft.reviewProfileId}
                      onChange={(reviewProfileId) => change({ reviewProfileId })}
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
                {!lictory && (
                  <Field
                    label="Automatic follow-ups per job"
                    hint="After red checks or requested changes."
                  >
                    {(wiring) => (
                      <NumberInput
                        wiring={wiring}
                        min={0}
                        max={10}
                        value={draft.maxFollowUps}
                        onChange={(maxFollowUps) => change({ maxFollowUps })}
                      />
                    )}
                  </Field>
                )}
              </div>
            </Panel>
          </>
        )}
      </SettingsForm>
    </Column>
  );
}

function Labels({
  value,
  onChange,
}: {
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
            <ProfileField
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

const eyesValue = { auto: undefined, always: true, never: false } as const;
const eyesOf = (fourEyes: boolean | undefined) =>
  fourEyes === undefined ? "auto" : fourEyes ? "always" : "never";
const eyesOptions = [
  { value: "auto", label: "Once two people can approve" },
  { value: "always", label: "Always" },
  { value: "never", label: "Not needed" },
] as const;
const byOrganization = "Required by the organization.";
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

function Autonomy({
  value,
  onChange,
  disabled,
}: {
  value: AutonomyLevel;
  onChange: (value: AutonomyLevel) => void;
  disabled: boolean;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label="Autonomy" className="grid sm:grid-cols-3">
      {(["assist", "build", "autopilot"] as const).map((level) => (
        <label
          key={level}
          className={cn(
            "flex gap-3 border-b px-4 py-3 transition-colors last:border-b-0 has-checked:bg-muted has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-ring sm:border-r sm:border-b-0 sm:last:border-r-0",
            disabled ? "opacity-60" : "hover:bg-muted/60",
          )}
        >
          <input
            type="radio"
            name={name}
            checked={value === level}
            disabled={disabled}
            onChange={() => onChange(level)}
            className="mt-0.5 size-4 shrink-0 accent-(--ink) outline-none!"
          />
          <span>
            <span className="block font-medium">{autonomyLabel[level]}</span>
            <span className="block text-xs leading-4 text-muted-foreground">
              {autonomyMeaning[level]}
            </span>
          </span>
        </label>
      ))}
    </div>
  );
}
