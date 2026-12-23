import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Download, X } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { api, Failure, read, send } from "../lib/api.ts";
import { since, fullTime, plural } from "../lib/format.ts";
import { client, queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Chip, Time } from "../ui/bits.tsx";
import { Button, buttonClass, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Field, Panel, TextInput, Toggle } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Failed, Problem, RowsLoading } from "../ui/states.tsx";
import { act, toast } from "../ui/toast.tsx";
import { More } from "../ui/more.tsx";
import { actionLabel, deedOf } from "./audit-words.ts";
import { auditQuery, type AuditFilter } from "./audit-query.ts";
import { SettingsActions } from "./settings.tsx";

const outcomes = [
  { value: "all", label: "Every outcome" },
  { value: "refused", label: "Refused" },
  { value: "failed", label: "Failed" },
] as const;

export default function Audit() {
  const { can } = useMe();
  const { data: members = [] } = useQuery({ ...queries.members(), enabled: can("manageMembers") });
  const [filter, setFilter] = useState<AuditFilter>({});
  const change = (patch: AuditFilter) => setFilter({ ...filter, ...patch });
  const wanted = useDeferredValue(filter);
  const { data: actions = [] } = useQuery({
    queryKey: ["audit", "actions"],
    queryFn: ({ signal }) =>
      read(api.audit.actions.$get({}, { init: { signal } })).then((r) => r.actions),
  });
  const query = useInfiniteQuery({
    queryKey: ["audit", auditQuery(wanted)],
    queryFn: ({ pageParam, signal }) =>
      read(
        api.audit.$get(
          {
            query: {
              ...auditQuery(wanted),
              limit: "100",
              ...(pageParam && { cursor: String(pageParam) }),
            },
          },
          { init: { signal } },
        ),
      ),
    initialPageParam: 0,
    getNextPageParam: (page) => page.cursor,
  });
  const entries = query.data?.pages.flatMap((p) => p.entries) ?? [];
  const filtered = Object.keys(auditQuery({ ...filter, reads: true })).length > 0;
  const actorName =
    filter.actor &&
    (members.find((m) => m.id === filter.actor)?.name ??
      entries.find((e) => e.actor.id === filter.actor)?.actor.name ??
      filter.actor);
  const save = async () => {
    // Fetched, not linked: a refusal is then told here and not on a page of its own.
    const response = await send(`/api/v1/audit/export?${new URLSearchParams(auditQuery(filter))}`);
    const url = URL.createObjectURL(await response.blob());
    const link = Object.assign(document.createElement("a"), {
      href: url,
      download: "audit.ndjson",
    });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return (
    <Panel>
      <SettingsActions>
        {can("manageOrganization") && <Webhook />}
        <Button onClick={() => act(save)}>
          <Download aria-hidden />
          Export
        </Button>
      </SettingsActions>
      <div
        role="search"
        aria-label="Filter entries"
        className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5"
      >
        {members.length > 0 && (
          <Select
            look="pill"
            label="Who"
            value={filter.actor ?? "all"}
            onChange={(actor) => change({ actor: actor === "all" ? undefined : actor })}
            options={[
              { value: "all", label: "Everyone" },
              ...members.map((m) => ({ value: m.id, label: m.name })),
              ...(filter.actor && !members.some((m) => m.id === filter.actor)
                ? [{ value: filter.actor, label: actorName! }]
                : []),
            ]}
          />
        )}
        <Select
          look="pill"
          label="Action"
          value={filter.action ?? "all"}
          onChange={(action) => change({ action: action === "all" ? undefined : action })}
          options={[
            { value: "all", label: "Every action" },
            ...actions.map((a) => ({ value: a, label: actionLabel(a) })),
          ]}
        />
        <Select
          look="pill"
          label="Outcome"
          value={filter.outcome ?? "all"}
          onChange={(outcome) => change({ outcome: outcome === "all" ? undefined : outcome })}
          options={outcomes}
        />
        <input
          type="date"
          aria-label="From"
          className="field h-7 w-auto! text-xs touch:h-10"
          max={filter.to}
          value={filter.from ?? ""}
          onChange={(e) => change({ from: e.target.value || undefined })}
        />
        <span aria-hidden className="text-muted-foreground">
          –
        </span>
        <input
          type="date"
          aria-label="To"
          className="field h-7 w-auto! text-xs touch:h-10"
          min={filter.from}
          value={filter.to ?? ""}
          onChange={(e) => change({ to: e.target.value || undefined })}
        />
        {filter.target && (
          <span className="inline-flex h-7 items-center gap-1 rounded-full bg-muted pr-0.5 pl-2.5 font-mono text-xs">
            {filter.target}
            <IconButton
              label="Show every target"
              className="size-6"
              onClick={() => change({ target: undefined })}
            >
              <X aria-hidden />
            </IconButton>
          </span>
        )}
        {filtered && (
          <Button variant="ghost" size="sm" onClick={() => setFilter({ reads: filter.reads })}>
            Clear
          </Button>
        )}
        <div className="ml-auto w-24">
          <Toggle
            label="Reads"
            checked={Boolean(filter.reads)}
            onChange={(reads) => change({ reads })}
          />
        </div>
      </div>
      {!query.data ? (
        query.error ? (
          <Failed error={query.error} retry={query.refetch} />
        ) : (
          <RowsLoading rows={8} />
        )
      ) : !entries.length ? (
        <p className="px-4 py-6 text-center text-muted-foreground">
          {filtered ? "Nothing matches." : "Nothing happened yet."}
        </p>
      ) : (
        <>
          <ul>
            {entries.map((e) => (
              <li key={e.id} className="border-b last:border-0">
                <details className="group">
                  <summary className="flex min-h-10 cursor-pointer list-none flex-wrap items-center gap-x-3 px-4 py-1.5 hover:bg-muted focus-inset [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
                      aria-hidden
                    />
                    <Deed entry={e} />
                    {e.outcome !== "done" && (
                      <Chip tone={e.outcome === "failed" ? "danger" : "neutral"}>
                        {e.outcome === "failed" ? "Failed" : "Refused"}
                      </Chip>
                    )}
                    <Time at={e.at} className="text-xs" />
                  </summary>
                  <div className="space-y-2 bg-muted/50 px-4 pt-1 pb-3 pl-10">
                    <p className="text-xs text-muted-foreground">
                      {fullTime(e.at)} · <span className="font-mono">{e.action}</span>
                    </p>
                    {Object.keys(e.data).length > 0 && (
                      <pre className="max-h-60 overflow-auto font-mono text-xs leading-5 break-all whitespace-pre-wrap">
                        {JSON.stringify(e.data, null, 2)}
                      </pre>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {e.target.kind === "job" && (
                        <Link
                          to="/jobs/$jobId"
                          params={{ jobId: e.target.id }}
                          className={buttonClass("secondary", "sm")}
                        >
                          Open job
                        </Link>
                      )}
                      <Button size="sm" onClick={() => change({ actor: e.actor.id })}>
                        Only {e.actor.name}
                      </Button>
                      <Button size="sm" onClick={() => change({ action: e.action })}>
                        Only this action
                      </Button>
                      <Button size="sm" onClick={() => change({ target: e.target.id })}>
                        Only this {e.target.kind.replace("_", " ")}
                      </Button>
                    </div>
                  </div>
                </details>
              </li>
            ))}
          </ul>
          <More query={query} />
        </>
      )}
    </Panel>
  );
}

type Entry = Awaited<
  ReturnType<Awaited<ReturnType<typeof api.audit.$get>>["json"]>
>["entries"][number];
function Deed({ entry: { action, actor, target } }: { entry: Entry }) {
  const { before, after } = deedOf(action);
  const name = target.name ?? target.kind.replaceAll("_", " ");
  return (
    <span className="min-w-0 flex-1 wrap-anywhere">
      <span className="font-medium">{actor.name}</span> {before}
      {after !== null && (
        <>
          {" "}
          <span className="font-medium">{name}</span>
          {after}
        </>
      )}
    </span>
  );
}

function Webhook() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Webhook</Button>
      {open && <WebhookSettings close={() => setOpen(false)} />}
    </>
  );
}

function WebhookSettings({ close }: { close: () => void }) {
  const hook = useQuery({
    queryKey: ["settings", "audit-webhook"],
    queryFn: () => read(api.audit.webhook.$get()),
    gcTime: 0,
    staleTime: 0,
  });
  return hook.data ? (
    <WebhookForm hook={hook.data.webhook} refetch={hook.refetch} close={close} />
  ) : (
    <Dialog open title="Audit webhook" onClose={close}>
      {hook.error ? <Failed error={hook.error} retry={hook.refetch} /> : <RowsLoading rows={2} />}
    </Dialog>
  );
}

type Hook = Awaited<
  ReturnType<Awaited<ReturnType<typeof api.audit.webhook.$get>>["json"]>
>["webhook"];

function WebhookForm({
  hook,
  refetch,
  close,
}: {
  hook: Hook;
  refetch: () => unknown;
  close: () => void;
}) {
  const [url, setUrl] = useState(hook?.url ?? "");
  const [header, setHeader] = useState({ name: "", value: "" });
  const [secret, setSecret] = useState("");
  const [removing, setRemoving] = useState(false);
  // The receiver so far did not take the last entries: the next try goes on without it.
  const [missed, setMissed] = useState(false);
  const query = missed ? { anyway: "true" } : {};
  async function change(run: () => Promise<unknown>, message: string) {
    try {
      await run();
    } catch (error) {
      if (error instanceof Failure && error.kind === "conflict") setMissed(true);
      throw error;
    }
    await saved(message);
  }
  async function saved(message: string) {
    toast(message);
    await Promise.all([
      client.invalidateQueries({ queryKey: ["audit"] }),
      client.invalidateQueries({ queryKey: ["settings", "audit-webhook"] }),
    ]);
    close();
  }
  return (
    <FormDialog
      title="Audit webhook"
      action={missed ? "Save anyway" : "Save"}
      onClose={close}
      run={() =>
        change(
          () =>
            api.audit.webhook.$put({
              query,
              json: { url, secret, header: header.name.trim() ? header : null },
            }),
          "Audit webhook saved",
        )
      }
    >
      {hook && <DeliveryState hook={hook} refetch={refetch} />}
      <Field label="Delivery URL" hint="Shift sends each audit entry here, in order.">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            type="url"
            pattern="https://.*"
            placeholder="https://"
            value={url}
            maxLength={2048}
            onChange={(e) => {
              setUrl(e.target.value);
              setMissed(false);
            }}
          />
        )}
      </Field>
      <Field
        label={hook ? "New signing secret" : "Signing secret"}
        hint="At least 32 characters. Verify X-Shift-Signature with HMAC-SHA256."
      >
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            type="password"
            autoComplete="new-password"
            minLength={32}
            maxLength={4096}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
        )}
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Header" hint="If the receiver asks for one.">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              placeholder="Authorization"
              pattern="[A-Za-z][A-Za-z0-9\-]*"
              maxLength={100}
              spellCheck={false}
              value={header.name}
              onChange={(e) => setHeader({ ...header, name: e.target.value })}
            />
          )}
        </Field>
        <Field label="Its value">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              type="password"
              autoComplete="off"
              required={header.name.trim() !== ""}
              maxLength={4096}
              value={header.value}
              onChange={(e) => setHeader({ ...header, value: e.target.value })}
            />
          )}
        </Field>
      </div>
      {hook && (
        <Button variant="ghost" className="text-destructive!" onClick={() => setRemoving(true)}>
          Remove webhook
        </Button>
      )}
      <Confirm
        open={removing}
        onClose={() => setRemoving(false)}
        title="Stop audit delivery?"
        action={missed ? "Remove anyway" : "Remove webhook"}
        run={() => change(() => api.audit.webhook.$delete({ query }), "Audit webhook removed")}
      >
        The audit log stays in Shift.
      </Confirm>
    </FormDialog>
  );
}

function DeliveryState({ hook, refetch }: { hook: NonNullable<Hook>; refetch: () => unknown }) {
  if (!hook.problem)
    return (
      <p className="text-muted-foreground">
        {hook.waiting ? `${plural(hook.waiting, "entry", "entries")} on the way.` : "Up to date."}
        {hook.deliveredAt && ` Last delivery ${since(hook.deliveredAt)}.`}
      </p>
    );
  return (
    <div className="space-y-2">
      <Problem>
        {hook.problem} {plural(hook.waiting, "entry", "entries")} waiting
        {hook.failingSince && `, since ${fullTime(hook.failingSince)}`}.
      </Problem>
      <Button
        size="sm"
        onClick={() =>
          act(async () => {
            await read(api.audit.webhook.retry.$post());
            await refetch();
          }, "Trying again")
        }
      >
        Try now
      </Button>
    </div>
  );
}
