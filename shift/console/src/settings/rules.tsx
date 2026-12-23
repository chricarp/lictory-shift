import type { PolicyFloor } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { Select } from "../ui/select.tsx";
import { mergeOptions } from "../lib/labels.ts";
import { Failure } from "../lib/api.ts";
import { queries, saveOrganizationSettings } from "../lib/queries.ts";
import { Hosts } from "../projects/hosts-field.tsx";
import { hostProblem } from "../projects/hosts.ts";
import { Checks, Field, flip, lines, Panel, SettingsForm, TextArea, Toggle } from "../ui/form.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";

type Draft = Omit<PolicyFloor, "requiredChecks" | "protectedPaths" | "allowedHosts"> & {
  checks: string;
  paths: string;
  hosts: string | null;
};

/** What every project keeps to. A project can only be stricter. */
export default function Rules() {
  const { data, error, refetch } = useQuery(queries.organizationSettings());
  const { data: connections = [] } = useQuery(queries.models());
  if (!data) return error ? <Failed error={error} retry={refetch} /> : <RowsLoading rows={4} />;
  const { requiredChecks, protectedPaths, allowedHosts, ...rest } = data.settings.floor;
  const value: Draft = {
    ...rest,
    personalConnections: rest.personalConnections ?? !data.enforced,
    checks: requiredChecks.join("\n"),
    paths: protectedPaths.join("\n"),
    hosts: allowedHosts && allowedHosts.join("\n"),
  };
  const save = async ({ checks, paths, hosts, ...draft }: Draft) => {
    const problem = hosts && hostProblem(hosts);
    if (problem) throw new Failure("invalid", problem);
    await saveOrganizationSettings({
      floor: {
        ...draft,
        // Unchanged, it goes on following single sign-on.
        personalConnections:
          draft.personalConnections === value.personalConnections
            ? rest.personalConnections
            : draft.personalConnections,
        requiredChecks: lines(checks),
        protectedPaths: lines(paths),
        allowedHosts: hosts === null ? null : lines(hosts),
      },
    });
  };
  const shared = connections
    .filter((c) => c.credentialKind !== "person")
    .map((c) => ({ id: c.id, label: c.name }));
  return (
    <>
      <p className="text-muted-foreground">For every project. A project can only be stricter.</p>
      <SettingsForm value={value} save={save}>
        {(draft, change) => (
          <>
            <Panel title="Before a merge">
              <div className="space-y-4 p-4">
                <Field
                  label="Who merges?"
                  hint="Minimum for every project. Choosing Shift lets projects opt into automatic merging."
                >
                  {({ id }) => (
                    <Select
                      id={id}
                      value={draft.mergeBy}
                      options={mergeOptions}
                      onChange={(mergeBy) => change({ mergeBy })}
                    />
                  )}
                </Field>
                <Lines
                  label="Required checks"
                  hint="Exact names on the code host, one per line."
                  value={draft.checks}
                  onChange={(checks) => change({ checks })}
                />
                <Lines
                  label="Protected paths"
                  hint="Changes here always need a person. One glob per line."
                  value={draft.paths}
                  onChange={(paths) => change({ paths })}
                />
              </div>
            </Panel>
            <Panel title="Where code may go">
              <div className="space-y-4 p-4">
                <Toggle
                  label="Only chosen model connections"
                  checked={draft.modelConnections !== null}
                  onChange={(only) =>
                    change({ modelConnections: only ? shared.map((c) => c.id) : null })
                  }
                />
                {draft.modelConnections && (
                  <Checks
                    legend="Model connections"
                    options={shared}
                    chosen={draft.modelConnections}
                    onChange={(id, on) =>
                      change({ modelConnections: flip(draft.modelConnections!, id, on) })
                    }
                  />
                )}
                <Toggle
                  label="People may use their own subscriptions and keys"
                  hint="Where the project allows it too."
                  checked={draft.personalConnections!}
                  onChange={(personalConnections) => change({ personalConnections })}
                />
                <Toggle
                  label="Only chosen hosts"
                  checked={draft.hosts !== null}
                  onChange={(only) => change({ hosts: only ? "registries" : null })}
                />
                {draft.hosts !== null && (
                  <Hosts value={draft.hosts} onChange={(hosts) => change({ hosts })} />
                )}
              </div>
            </Panel>
          </>
        )}
      </SettingsForm>
    </>
  );
}

const Lines = ({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (value: string) => void;
}) => (
  <Field label={label} hint={hint}>
    {(wiring) => (
      <TextArea
        wiring={wiring}
        rows={3}
        spellCheck={false}
        className="font-mono text-xs!"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    )}
  </Field>
);
