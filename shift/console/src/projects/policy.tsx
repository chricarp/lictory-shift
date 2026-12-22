import type { AutonomyLevel, ProjectPolicy as Policy } from "@lictory/shift-contracts";
import { useId } from "react";
import { cn } from "../lib/cn.ts";
import { autonomyLabel, autonomyMeaning } from "../lib/labels.ts";
import { Column } from "../shell/page.tsx";
import { Field, lines, Panel, SettingsForm, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Problem } from "../ui/states.tsx";
import { inputOf } from "./form.ts";
import { useProject } from "./project.tsx";
import { ProfileField } from "./repository-fields.tsx";

type Draft = Omit<Policy, "requiredChecks" | "protectedPaths" | "intake"> & {
  checks: string;
  paths: string;
  labels: string;
};
const draftOf = ({ requiredChecks, protectedPaths, intake, ...rest }: Policy): Draft => ({
  ...rest,
  checks: requiredChecks.join("\n"),
  paths: protectedPaths.join("\n"),
  labels: intake.labels.join("\n"),
});
const policyOf = ({ checks, paths, labels, ...rest }: Draft): Policy => ({
  ...rest,
  requiredChecks: lines(checks),
  protectedPaths: lines(paths),
  intake: { labels: lines(labels) },
});

export function ProjectPolicy() {
  const { project, managed, save } = useProject();
  const lictory = project.managedBy === "lictory";
  return (
    <Column>
      {lictory && (
        <p className="rounded-xl bg-muted px-4 py-3">
          Lictory decides about this project's work. Autonomy is set there.
        </p>
      )}
      <SettingsForm
        value={draftOf(project.policy)}
        save={(draft) => save({ ...inputOf(project), policy: policyOf(draft) })}
        readOnly={!managed}
      >
        {(draft, change) => (
          <>
            <Panel title="Autonomy">
              <Autonomy
                value={draft.autonomy}
                onChange={(autonomy) => change({ autonomy })}
                disabled={lictory || !managed}
              />
              {draft.autonomy === "autopilot" && !lines(draft.checks).length && (
                <Problem className="border-t px-4 py-3">
                  Autopilot merges nothing until a check is required.
                </Problem>
              )}
              {draft.autonomy !== "assist" && (
                <div className="border-t p-4">
                  <Field label="Issue labels that start a job" hint="One per line.">
                    {(wiring) => (
                      <TextArea
                        wiring={wiring}
                        rows={2}
                        className="min-h-9!"
                        value={draft.labels}
                        onChange={(e) => change({ labels: e.target.value })}
                      />
                    )}
                  </Field>
                </div>
              )}
            </Panel>
            <Panel title="Before a merge">
              <div className="space-y-4 p-4">
                <Field label="Required checks" hint="Exact names on the code host, one per line.">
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
                  checked={draft.requireHumanReview}
                  disabled={!managed}
                  onChange={(requireHumanReview) => change({ requireHumanReview })}
                />
                <ProfileField
                  label="Reviewing agent"
                  none="None"
                  value={draft.reviewProfileId}
                  onChange={(reviewProfileId) => change({ reviewProfileId })}
                />
                <Field
                  label="Protected paths"
                  hint="Changes here always need a person. One glob per line."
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
              </div>
            </Panel>
          </>
        )}
      </SettingsForm>
    </Column>
  );
}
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
