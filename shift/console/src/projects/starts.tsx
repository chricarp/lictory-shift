import type { ProjectPolicy as Policy } from "@lictory/shift-contracts";
import { Plus, X } from "lucide-react";
import { Failure } from "../lib/api.ts";
import { Button, IconButton } from "../ui/button.tsx";
import { Field, Panel, SettingsForm, TextInput, Toggle } from "../ui/form.tsx";
import { inputOf } from "./form.ts";
import { useProject } from "./project.tsx";
import { AgentField } from "./repository-fields.tsx";
import { NumberInput } from "./rules.tsx";

type Draft = Pick<Policy, "repairDefaultBranch" | "maxFollowUps"> & {
  /** Which label starts a job, and for which agent. Null: the project's own. */
  issues: boolean;
  labels: { name: string; agent: string | null }[];
};

/** What starts work here when something happens on the code host. */
export function Starts() {
  const { project, managed, save } = useProject();
  const { policy } = project;
  if (!project.repository.connectionId)
    return (
      <Panel title="From the code host">
        <p className="p-4 text-muted-foreground">
          Connect a code host to start jobs from issue labels and failed checks.
        </p>
      </Panel>
    );
  return (
    <SettingsForm<Draft>
      value={{
        repairDefaultBranch: policy.repairDefaultBranch,
        maxFollowUps: policy.maxFollowUps,
        issues: policy.intake.enabled,
        labels: policy.intake.labels.map((name) => ({
          name,
          agent: policy.intake.agents?.[name] ?? null,
        })),
      }}
      save={async ({ issues, labels, ...rest }) => {
        const named = labels.flatMap((l) => (l.name.trim() ? [{ ...l, name: l.name.trim() }] : []));
        if (issues && !named.length)
          throw new Failure("invalid", "Add an issue label or turn off starts from issues.");
        await save({
          ...inputOf(project),
          policy: {
            ...policy,
            ...rest,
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
        <Panel title="From the code host">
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
              label="Start a repair job when the default branch fails"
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
          </div>
        </Panel>
      )}
    </SettingsForm>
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
