import type { scheduleInput } from "@lictory/shift-contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CalendarClock, Ellipsis, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { useDeferredValue, useId, useState } from "react";
import { api, messageOf, read } from "../lib/api.ts";
import { client, queries } from "../lib/queries.ts";
import { Column } from "../shell/page.tsx";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, Panel, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Row, Rows } from "../ui/rows.tsx";
import { Empty } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { Select } from "../ui/select.tsx";
import { describeCron, presets } from "./cron.ts";
import { useProject } from "./project.tsx";
import { AgentField } from "./repository-fields.tsx";
import { Starts } from "./starts.tsx";
import { Triggers } from "./triggers.tsx";

type ScheduleInput = (typeof scheduleInput)["_output"];
type Schedule = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.schedules>["queryFn"]>>
>[number];
const inZone = (iso: string, timeZone: string) =>
  new Date(iso).toLocaleString(undefined, {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export function ProjectSchedules() {
  const { project, managed } = useProject();
  const navigate = useNavigate();
  const query = useQuery(queries.schedules(project.id));
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const [removing, setRemoving] = useState<Schedule | null>(null);
  const refresh = () =>
    client.invalidateQueries({ queryKey: ["project", project.id, "schedules"] });
  const editable = managed && !project.archived && project.managedBy === "shift";
  const create = editable && (
    <Button size="sm" onClick={() => setEditing("new")}>
      <Plus aria-hidden />
      New schedule
    </Button>
  );
  const runNow = (id: string) =>
    act(async () => {
      const { jobId } = await read(api.schedules[":id"].run.$post({ param: { id } }));
      await navigate({ to: "/jobs/$jobId", params: { jobId } });
    });
  return (
    <Column>
      <Starts />
      <Panel title="Schedules" action={query.data?.length ? create : undefined}>
        <Rows
          query={query}
          empty={
            <Empty icon={<CalendarClock />} title="No schedules yet" action={create || undefined} />
          }
        >
          {(s) => (
            <Row
              key={s.id}
              faded={!s.enabled}
              title={s.title}
              meta={
                <>
                  {describeCron(s.cron)}, {s.timeZone}
                  {s.enabled && s.nextRunAt && ` · next ${inZone(s.nextRunAt, s.timeZone)}`}
                  {s.lastRunAt && (
                    <>
                      {" · last "}
                      {s.lastJobId ? (
                        <Link
                          to="/jobs/$jobId"
                          params={{ jobId: s.lastJobId }}
                          className="rounded-sm underline decoration-input underline-offset-3 hover:decoration-current"
                        >
                          {inZone(s.lastRunAt, s.timeZone)}
                        </Link>
                      ) : (
                        inZone(s.lastRunAt, s.timeZone)
                      )}
                    </>
                  )}
                  {s.problem && (
                    <span className="block text-destructive">
                      {!s.enabled
                        ? "Turned off: "
                        : s.skipped > 1
                          ? `Skipped ${s.skipped} times: `
                          : "Did not run: "}
                      {s.problem}
                    </span>
                  )}
                </>
              }
            >
              {!s.enabled && <Chip>Off</Chip>}
              {editable && (
                <>
                  <Button size="sm" onClick={() => runNow(s.id)}>
                    <Play aria-hidden />
                    Run now
                  </Button>
                  <Menu
                    trigger={
                      <IconButton label={`Actions for ${s.title}`} className="-mr-2">
                        <Ellipsis aria-hidden />
                      </IconButton>
                    }
                  >
                    <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(s)}>
                      Edit
                    </MenuItem>
                    <MenuLine />
                    <MenuItem danger icon={<Trash2 aria-hidden />} onSelect={() => setRemoving(s)}>
                      Delete
                    </MenuItem>
                  </Menu>
                </>
              )}
            </Row>
          )}
        </Rows>
      </Panel>
      {editable && <Triggers projectId={project.id} />}
      {editing && (
        <EditSchedule
          projectId={project.id}
          schedule={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={refresh}
        />
      )}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Delete ${removing?.title}?`}
        action="Delete"
        run={async () => {
          await read(api.schedules[":id"].$delete({ param: { id: removing!.id } }));
          await refresh();
        }}
      >
        Jobs it started stay.
      </Confirm>
    </Column>
  );
}

function EditSchedule({
  projectId,
  schedule,
  onClose,
  onSaved,
}: {
  projectId: string;
  schedule: Schedule | null;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
}) {
  const [draft, setDraft] = useState<ScheduleInput>({
    projectId,
    title: schedule?.title ?? "",
    task: schedule?.task ?? "",
    agentId: schedule?.agentId ?? null,
    cron: schedule?.cron ?? presets[0]!.cron,
    timeZone: schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    enabled: schedule?.enabled ?? true,
  });
  const change = (patch: Partial<ScheduleInput>) => setDraft({ ...draft, ...patch });
  const [custom, setCustom] = useState(!presets.some((p) => p.cron === draft.cron));
  const zones = useId();
  const when = useDeferredValue(`${draft.cron}|${draft.timeZone}`);
  const preview = useQuery({
    queryKey: ["schedule-preview", when],
    queryFn: ({ signal }) => {
      const [cron, timeZone] = when.split("|") as [string, string];
      return read(api.schedules.preview.$post({ json: { cron, timeZone } }, { init: { signal } }));
    },
    enabled: draft.cron.length > 8,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 60_000,
  });
  return (
    <FormDialog
      title={schedule ? "Edit schedule" : "New schedule"}
      action={schedule ? "Save" : "Create schedule"}
      width="max-w-lg"
      onClose={onClose}
      run={async () => {
        await read(
          schedule
            ? api.schedules[":id"].$put({ param: { id: schedule.id }, json: draft })
            : api.schedules.$post({ json: draft }),
        );
        await onSaved();
        onClose();
      }}
    >
      <Field label="Title">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            autoFocus
            maxLength={200}
            value={draft.title}
            onChange={(e) => change({ title: e.target.value })}
          />
        )}
      </Field>
      <Field label="Task">
        {(wiring) => (
          <TextArea
            wiring={wiring}
            required
            rows={4}
            maxLength={50_000}
            value={draft.task}
            onChange={(e) => change({ task: e.target.value })}
          />
        )}
      </Field>
      <AgentField
        projectId={projectId}
        scheduled
        label="Agent"
        none="The project's agent"
        value={draft.agentId}
        onChange={(agentId) => change({ agentId })}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Repeats">
          {({ id }) => (
            <Select
              id={id}
              value={custom ? "custom" : draft.cron}
              onChange={(next) => {
                setCustom(next === "custom");
                if (next !== "custom") change({ cron: next });
              }}
              options={[
                ...presets.map((p) => ({ value: p.cron, label: p.label })),
                { value: "custom", label: "Cron expression" },
              ]}
            />
          )}
        </Field>
        <Field label="Time zone">
          {(wiring) => (
            <>
              <TextInput
                wiring={wiring}
                required
                list={zones}
                maxLength={60}
                value={draft.timeZone}
                onChange={(e) => change({ timeZone: e.target.value })}
              />
              <datalist id={zones}>
                {Intl.supportedValuesOf("timeZone").map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </>
          )}
        </Field>
      </div>
      {custom && (
        <Field label="Cron expression" hint="Minute, hour, day, month, weekday">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              minLength={9}
              maxLength={100}
              spellCheck={false}
              className="font-mono"
              value={draft.cron}
              onChange={(e) => change({ cron: e.target.value })}
            />
          )}
        </Field>
      )}
      <div aria-live="polite" className="rounded-lg bg-muted px-3 py-2 text-xs leading-5">
        <p className="font-medium">Next runs</p>
        {preview.error ? (
          <p className="text-destructive">{messageOf(preview.error)}</p>
        ) : (
          <ul className="text-muted-foreground tabular-nums">
            {(preview.data?.runs ?? []).slice(0, 3).map((at) => (
              <li key={at}>{inZone(at, when.split("|")[1]!)}</li>
            ))}
          </ul>
        )}
      </div>
      <Toggle label="On" checked={draft.enabled} onChange={(enabled) => change({ enabled })} />
    </FormDialog>
  );
}
