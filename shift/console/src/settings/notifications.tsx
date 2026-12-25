import {
  events,
  methods,
  type Preferences,
  type EventKind,
  type Receiver,
  type Method,
  usual,
} from "@lictory/shift-contracts/notifications";
import { useQuery } from "@tanstack/react-query";
import { Mail, MessagesSquare, Plus, Smartphone, Webhook } from "lucide-react";
import { useState } from "react";
import { desktop } from "../lib/desktop.ts";
import { api, Failure, read } from "../lib/api.ts";
import { fullTime, plural } from "../lib/format.ts";
import { queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Segmented, Time } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, flip, Panel, SettingsForm, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Row } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import { act, toast } from "../ui/toast.tsx";
import { SettingsActions } from "./settings.tsx";

type Channel = NonNullable<ReturnType<typeof useChannels>["data"]>["channels"][number];
const useChannels = () => useQuery(queries.notifications());
const device = "shift.push";
type Can = ReturnType<typeof useMe>["can"];
/** The alerts that can reach this person there. Some are about more than one project's jobs. */
const offered = (kinds: readonly EventKind[], can: Can, project = false) =>
  kinds.filter((id) => {
    if (id === "machine") return !project && can("readFleet");
    if (id === "budget") return can("readUsage") || can("manageBudgets");
    if (id === "connection") return !project;
    if (id === "delivery") return !project && can("manageOrganization");
    return true;
  });
const defaults = (mine: boolean, can: Can, project = false): Preferences => ({
  mine,
  kinds: offered(usual, can, project),
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  quiet: null,
  report: null,
});
const personal = (m: Method) => m === "email" || m === "push";

async function subscribe(): Promise<Receiver> {
  try {
    if ((await Notification.requestPermission()) !== "granted")
      throw new Failure(
        "invalid",
        "Allow notifications for this site in your browser settings, then try again.",
      );
    const { key } = await read(api.notifications.key.$post());
    await navigator.serviceWorker.register("/push.js");
    const worker = await navigator.serviceWorker.ready;
    const subscription = await worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    });
    const { endpoint, keys } = subscription.toJSON();
    if (endpoint && keys?.auth && keys.p256dh)
      return { method: "push", endpoint, keys: { auth: keys.auth, p256dh: keys.p256dh } };
  } catch (error) {
    if (error instanceof Failure) throw error;
  }
  throw new Failure(
    "unavailable",
    "Push could not start. Check this browser’s notification settings and try again.",
  );
}

export default () => <Destinations shared={false} />;
export const Channels = () => <Destinations shared />;
/** Where alerts go: a person's own ways, or the organization's channels. */
function Destinations({ shared }: { shared: boolean }) {
  const query = useChannels();
  const { me, can } = useMe();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [remove, setRemove] = useState<Channel | null>(null);
  const refresh = async () => {
    await query.refetch();
  };
  const add = async (receiver: Receiver, preferences: Preferences) => {
    const { id } = await read(api.notifications.$post({ json: { receiver, preferences } }));
    if (receiver.method === "push") localStorage.setItem(device, id);
    await refresh();
    setAdding(false);
    setEditing(id);
  };
  if (!query.data)
    return query.error ? (
      <Failed error={query.error} retry={query.refetch} />
    ) : (
      <RowsLoading rows={2} />
    );
  const { channels, email } = query.data;
  const supported =
    "PushManager" in window && "Notification" in window && "serviceWorker" in navigator;
  const show = (c: Channel) => (
    <Destination
      key={c.id}
      channel={c}
      refresh={refresh}
      editing={editing === c.id}
      edit={() => setEditing(editing === c.id ? null : c.id)}
      remove={() => setRemove(c)}
    />
  );
  const chosen = channels.filter((c) => personal(c.method) !== shared);
  return (
    <>
      {!shared && (
        <Panel>
          <ul>
            {chosen.map(show)}
            {!desktop && !channels.some((c) => c.id === localStorage.getItem(device)) && (
              <Row
                icon={<Smartphone />}
                title="Push on this device"
                meta={
                  supported
                    ? "Get an alert even when Shift is closed."
                    : "Use HTTPS and a browser with push support. On iPhone, add Shift to your Home Screen first."
                }
              >
                {supported && (
                  <Button
                    size="sm"
                    onClick={() => act(async () => add(await subscribe(), defaults(true, can)))}
                  >
                    Enable push
                  </Button>
                )}
              </Row>
            )}
            {!channels.some((c) => c.method === "email") && (
              <Row
                icon={<Mail />}
                title="Email"
                meta={
                  email
                    ? me?.person.email
                    : "To use it, set SHIFT_SMTP_URL and SHIFT_SMTP_FROM for the hub."
                }
              >
                {email && (
                  <Button
                    size="sm"
                    onClick={() => act(() => add({ method: "email" }, defaults(true, can)))}
                  >
                    Enable email
                  </Button>
                )}
              </Row>
            )}
          </ul>
        </Panel>
      )}
      {shared && (
        <Panel>
          <SettingsActions>
            <Button onClick={() => setAdding(true)}>
              <Plus aria-hidden />
              Add channel
            </Button>
          </SettingsActions>
          {chosen.length ? (
            <ul>{chosen.map(show)}</ul>
          ) : (
            <p className="p-4 text-muted-foreground">
              Send updates to Slack, Teams or a signed webhook for one project or all projects.
            </p>
          )}
        </Panel>
      )}
      {adding && <NewChannel add={add} close={() => setAdding(false)} />}
      {remove && (
        <Confirm
          open
          onClose={() => setRemove(null)}
          title={`Remove ${methods[remove.method]}?`}
          action="Remove"
          run={async () => {
            await api.notifications[":id"].$delete({ param: { id: remove.id } });
            if (remove.id === localStorage.getItem(device)) {
              localStorage.removeItem(device);
              await navigator.serviceWorker
                ?.getRegistration()
                .then((r) => r?.pushManager.getSubscription())
                .then((s) => s?.unsubscribe())
                .catch(() => {});
            }
            await refresh();
            setRemove(null);
          }}
        >
          This destination will stop receiving alerts and reports.
        </Confirm>
      )}
    </>
  );
}

function Destination({
  channel: c,
  refresh,
  editing,
  edit,
  remove,
}: {
  channel: Channel;
  refresh: () => Promise<void>;
  editing: boolean;
  edit: () => void;
  remove: () => void;
}) {
  const projects = useProjects();
  const endpoint = api.notifications[":id"];
  const param = { id: c.id };
  const { method, preferences: p } = c;
  const Icon =
    method === "push"
      ? Smartphone
      : method === "email"
        ? Mail
        : method === "webhook"
          ? Webhook
          : MessagesSquare;
  const name =
    method === "push"
      ? localStorage.getItem(device) === c.id
        ? "Push on this device"
        : "Push · " + fullTime(c.createdAt)
      : methods[method];
  const scope = c.projectId
    ? projects.byId(c.projectId)?.name
    : p.mine
      ? "My jobs"
      : method === "push" || method === "email"
        ? "All projects"
        : "All non-private projects";
  const meta = [
    scope,
    plural(p.kinds.length, "alert"),
    !editing && p.report && "Report at " + p.report,
    !editing && p.quiet && "Quiet " + p.quiet.start + "–" + p.quiet.end,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className="border-b last:border-0">
      <div className="flex flex-wrap items-center gap-3 p-4">
        <Icon className="size-4 text-muted-foreground" aria-hidden />
        <div className="min-w-32 flex-1">
          <p className="font-medium">{name}</p>
          <p className="text-xs leading-5 text-muted-foreground">{meta}</p>
          {c.problem ? (
            <p role="alert" className="text-xs text-destructive">
              {c.problem}
            </p>
          ) : (
            c.deliveredAt && (
              <p className="text-xs text-muted-foreground">
                Last sent <Time at={c.deliveredAt} />
              </p>
            )
          )}
        </div>
        <div className="ml-auto flex gap-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              const ok = await act(() => endpoint.test.$post({ param }));
              if (ok) toast("Test sent");
              await refresh();
            }}
          >
            Send a test
          </Button>
          <Button size="sm" aria-expanded={editing} onClick={edit}>
            {editing ? "Close" : "Edit"}
          </Button>
        </div>
      </div>
      {editing && (
        <div className="space-y-4 border-t p-4">
          <SettingsForm
            value={p}
            save={async (json) => {
              await endpoint.$put({ param, json });
              await refresh();
            }}
          >
            {(draft, change) => (
              <Options
                value={draft}
                change={change}
                personal={personal(c.method)}
                project={!!c.projectId}
              />
            )}
          </SettingsForm>
          <Button size="sm" variant="ghost" className="text-destructive" onClick={remove}>
            Remove {methods[method].toLowerCase()}
          </Button>
        </div>
      )}
    </li>
  );
}

function Options({
  value: p,
  change,
  personal,
  project,
}: {
  value: Preferences;
  change: (patch: Partial<Preferences>) => void;
  personal: boolean;
  project: boolean;
}) {
  const { can } = useMe();
  const quiet = p.quiet;
  return (
    <>
      {personal && (
        <Segmented
          label="Jobs"
          value={p.mine ? "mine" : "all"}
          onChange={(v) => change({ mine: v === "mine" })}
          options={[
            { value: "mine", label: "My jobs" },
            { value: "all", label: "All jobs" },
          ]}
        />
      )}
      <fieldset>
        <legend className="mb-1.5 text-xs font-medium">Alerts</legend>
        <div className="grid gap-x-4 sm:grid-cols-2">
          {offered(Object.keys(events) as EventKind[], can, project).map((id) => (
            <label key={id} className="flex min-h-8 items-center gap-2.5 touch:min-h-11">
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-(--ink)"
                checked={p.kinds.includes(id)}
                onChange={(e) => change({ kinds: flip(p.kinds, id, e.target.checked) })}
              />
              {events[id]}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="space-y-3 border-t pt-4">
        <Toggle
          label="Quiet hours"
          hint="When quiet hours end, Shift sends alerts that still apply."
          checked={!!quiet}
          onChange={(on) => change({ quiet: on ? { start: "22:00", end: "07:00" } : null })}
        />
        {quiet && (
          <div className="grid grid-cols-2 gap-3">
            {(["start", "end"] as const).map((field) => (
              <Field key={field} label={field === "start" ? "From" : "Until"}>
                {(w) => (
                  <TextInput
                    wiring={w}
                    type="time"
                    required
                    value={quiet[field]}
                    onChange={(e) => change({ quiet: { ...quiet, [field]: e.target.value } })}
                  />
                )}
              </Field>
            ))}
          </div>
        )}
        <Toggle
          label="Morning report"
          hint="Changes, open questions, failures and cost. Skips days without activity."
          checked={p.report !== null}
          onChange={(on) => change({ report: on ? "08:00" : null })}
        />
        {p.report !== null && (
          <Field label="Send at">
            {(w) => (
              <TextInput
                wiring={w}
                required
                type="time"
                value={p.report ?? ""}
                onChange={(e) => change({ report: e.target.value })}
              />
            )}
          </Field>
        )}
        {(quiet || p.report !== null) && (
          <Field label="Time zone">
            {(w) => (
              <TextInput
                wiring={w}
                value={p.zone}
                required
                onChange={(e) => change({ zone: e.target.value })}
              />
            )}
          </Field>
        )}
      </div>
    </>
  );
}

function NewChannel({
  add,
  close,
}: {
  add: (receiver: Receiver, p: Preferences) => Promise<void>;
  close: () => void;
}) {
  const [method, setMethod] = useState<"slack" | "teams" | "webhook">("slack");
  const [project, setProject] = useState("all");
  const projects = useProjects();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const { can } = useMe();
  const [p, set] = useState(() => defaults(false, can));
  const projectId = project === "all" ? null : project;
  return (
    <FormDialog
      title="Add channel"
      action="Add channel"
      width="max-w-lg"
      onClose={close}
      run={() =>
        add(
          method === "webhook" ? { method, url, secret, projectId } : { method, url, projectId },
          p,
        )
      }
    >
      <Segmented
        label="Channel"
        value={method}
        onChange={setMethod}
        options={
          [
            { value: "slack", label: "Slack" },
            { value: "teams", label: "Teams" },
            { value: "webhook", label: "Signed webhook" },
          ] as const
        }
      />
      <Field label="Project">
        {(w) => (
          <Select
            {...w}
            value={project}
            onChange={setProject}
            options={[
              { value: "all", label: "All non-private projects" },
              ...projects.list
                .filter((t) => t.capabilities.includes("manageProject"))
                .map((t) => ({ value: t.id, label: t.name })),
            ]}
          />
        )}
      </Field>
      <Field label="Incoming webhook URL">
        {(w) => (
          <TextInput
            wiring={w}
            autoComplete="off"
            type="url"
            pattern="https://.*"
            placeholder="https://"
            required
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        )}
      </Field>
      {method === "webhook" && (
        <Field
          label="Signing secret"
          hint="At least 24 characters. Verify X-Shift-Signature with HMAC-SHA256."
        >
          {(w) => (
            <TextInput
              wiring={w}
              autoComplete="new-password"
              type="password"
              minLength={24}
              required
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          )}
        </Field>
      )}
      <Options
        value={p}
        change={(patch) => set({ ...p, ...patch })}
        personal={false}
        project={!!projectId}
      />
    </FormDialog>
  );
}
