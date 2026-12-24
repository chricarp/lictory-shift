import { TOKEN_DAYS, type OrganizationSettings } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { queries, saveOrganizationSettings } from "../lib/queries.ts";
import { Days, Field, Panel, SettingsForm, Toggle } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { useMe } from "../lib/session.ts";
import { Failed, RowsLoading } from "../ui/states.tsx";
import SingleSignOn from "./single-sign-on.tsx";

/** The usual answers, and whatever else was set through the API. */
const choices = (value: number, usual: Record<number, string>, unit: string) =>
  Object.entries({ [value]: `${value} ${unit}`, ...usual }).map(([id, label]) => ({
    value: id,
    label,
  }));

type Draft = Pick<
  OrganizationSettings,
  "sessionHours" | "requireSecondFactor" | "tokenMaxDays" | "signOnDays"
>;

/** How people and tokens get in, and for how long. */
export default function SignIn() {
  const { can } = useMe();
  const { data, error, refetch } = useQuery(queries.organizationSettings());
  if (!data) return error ? <Failed error={error} retry={refetch} /> : <RowsLoading rows={4} />;
  const { sessionHours, requireSecondFactor, tokenMaxDays, signOnDays } = data.settings;
  return (
    <>
      <SettingsForm<Draft>
        value={{ sessionHours, requireSecondFactor, tokenMaxDays, signOnDays }}
        save={saveOrganizationSettings}
      >
        {(draft, change) => (
          <>
            <Panel>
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
                <Field label="Longest life of an access token">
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
                    label="Pause tokens without a sign-in after"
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
      {can("manageSignIn") && <SingleSignOn />}
    </>
  );
}
