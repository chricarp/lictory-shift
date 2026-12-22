import { useQuery } from "@tanstack/react-query";
import { queries, saveOrganizationSettings } from "../lib/queries.ts";
import { Days, Panel, SettingsForm } from "../ui/form.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";

export default function Retention() {
  const { data, error, refetch } = useQuery(queries.organizationSettings());
  if (!data) return error ? <Failed error={error} retry={refetch} /> : <RowsLoading rows={2} />;
  return (
    <SettingsForm
      value={{ retentionDays: data.settings.retentionDays }}
      save={saveOrganizationSettings}
    >
      {(draft, change) => (
        <Panel>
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
      )}
    </SettingsForm>
  );
}
