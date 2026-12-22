import { TOKEN_DAYS, type OrganizationSettings } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { queries, saveOrganizationSettings } from "../lib/queries.ts";
import { Field, Panel, SettingsForm, TextInput, Toggle } from "../ui/form.tsx";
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
  const { floor: _, ...value } = data.settings;
  return (
    <SettingsForm<Omit<OrganizationSettings, "floor">>
      value={value}
      save={saveOrganizationSettings}
    >
      {(draft, change) => (
        <>
          <Panel title="Sign-in">
            <div className="space-y-4 p-4">
              <Field label="Sign in again after">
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
          <Panel title="API tokens">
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
          <Panel title="Retention">
            <div className="p-4">
              <Days
                label="Delete transcripts after"
                hint="Counted from the end of a job, with its instructions, diffs and single model calls. Results, evidence and the audit log stay."
                max={3650}
                value={draft.retentionDays}
                onChange={(retentionDays) => change({ retentionDays })}
              />
            </div>
          </Panel>
        </>
      )}
    </SettingsForm>
  );
}

const Days = ({
  label,
  hint,
  max,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) => (
  <Field label={label} hint={hint}>
    {(wiring) => (
      <div className="flex items-center gap-2">
        <TextInput
          wiring={wiring}
          type="number"
          inputMode="numeric"
          required
          min={1}
          max={max}
          className="w-24!"
          value={Number.isNaN(value) ? "" : value}
          onChange={(e) => onChange(e.target.valueAsNumber)}
        />
        days
      </div>
    )}
  </Field>
);
