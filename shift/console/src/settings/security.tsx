import { TOKEN_DAYS, type OrganizationSettings } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { queries, saveOrganizationSettings } from "../lib/queries.ts";
import { Days, Field, Panel, SettingsForm, Toggle } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";

/** The usual answers, and whatever else was set through the API. */
const choices = (value: number, usual: Record<number, string>, unit: string) =>
  Object.entries({ [value]: `${value} ${unit}`, ...usual }).map(([id, label]) => ({
    value: id,
    label,
  }));

export default function Security() {
  const { data, error, refetch } = useQuery(queries.organizationSettings());
  if (!data) return error ? <Failed error={error} retry={refetch} /> : <RowsLoading rows={4} />;
  const { floor: _, retentionDays: __, ...stored } = data.settings;
  const value = { ...stored, privateProjects: stored.privateProjects ?? data.enforced };
  return (
    <SettingsForm<Omit<OrganizationSettings, "floor" | "retentionDays">>
      value={value}
      save={({ privateProjects, ...draft }) =>
        saveOrganizationSettings({
          ...draft,
          // Unchanged, it goes on following single sign-on.
          ...(privateProjects !== value.privateProjects && { privateProjects }),
        })
      }
    >
      {(draft, change) => (
        <>
          <Panel title="Sign-in">
            <div className="space-y-4 p-4">
              <Field label="Sign in again after" hint="At most 12 hours with single sign-on">
                {({ id }) => (
                  <Select
                    id={id}
                    value={String(draft.sessionHours)}
                    onChange={(hours) => change({ sessionHours: Number(hours) })}
                    options={choices(
                      draft.sessionHours,
                      { 8: "8 hours", 24: "1 day", 168: "7 days", 720: "30 days" },
                      "hours",
                    )}
                  />
                )}
              </Field>
              <Toggle
                label="Second factor for owners and admins"
                hint="For sign-in with a password. Single sign-on brings its own."
                checked={draft.requireSecondFactor}
                onChange={(requireSecondFactor) => change({ requireSecondFactor })}
              />
            </div>
          </Panel>
          <Panel title="Projects">
            <div className="p-4">
              <Toggle
                label="New projects are private"
                hint="Only their members and owners see them."
                checked={draft.privateProjects!}
                onChange={(privateProjects) => change({ privateProjects })}
              />
            </div>
          </Panel>
          <Panel title="Access tokens">
            <div className="space-y-4 p-4">
              <Field label="Longest life">
                {({ id }) => (
                  <Select
                    id={id}
                    value={String(draft.tokenMaxDays)}
                    onChange={(days) => change({ tokenMaxDays: Number(days) })}
                    options={choices(
                      draft.tokenMaxDays,
                      { 30: "30 days", [TOKEN_DAYS]: "90 days", 365: "1 year" },
                      "days",
                    )}
                  />
                )}
              </Field>
              {data.enforced && (
                <Days
                  label="Pause without a sign-in after"
                  hint="Personal tokens and schedules of whoever stopped signing in. They go on with the next sign-in."
                  max={90}
                  value={draft.signOnDays}
                  onChange={(signOnDays) => change({ signOnDays })}
                />
              )}
            </div>
          </Panel>
        </>
      )}
    </SettingsForm>
  );
}
