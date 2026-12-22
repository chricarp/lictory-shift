import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronRight, Download, X } from "lucide-react";
import { useDeferredValue, useId, useState } from "react";
import { api, read, send } from "../lib/api.ts";
import { fullTime } from "../lib/format.ts";
import { client, queries } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Time } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Field, Panel, TextInput } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import { act, toast } from "../ui/toast.tsx";
import { More } from "../work/work.tsx";
import { auditQuery, type AuditFilter } from "./audit-query.ts";
import { SettingsActions } from "./settings.tsx";

export default function Audit() {
  const { can } = useMe();
  const { data: members = [] } = useQuery({ ...queries.members(), enabled: can("manageMembers") });
  const [filter, setFilter] = useState<AuditFilter>({});
  const change = (patch: AuditFilter) => setFilter({ ...filter, ...patch });
  const wanted = useDeferredValue(filter);
  const actions = useId();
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
  const known = [...new Set(entries.map((e) => e.action))].toSorted();
  const filtered = Object.keys(auditQuery(filter)).length > 0;
  const actorName =
    filter.actor &&
    (members.find((m) => m.id === filter.actor)?.name ??
      entries.find((e) => e.actor.id === filter.actor)?.actor.name ??
      filter.actor);
  const save = async () => {
    // Fetched, not linked: only a request of our own says which organization it is about.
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
        <input
          aria-label="Action"
          placeholder="Action"
          list={actions}
          spellCheck={false}
          className="field h-7 w-40! font-mono text-xs touch:h-10"
          value={filter.action ?? ""}
          onChange={(e) => change({ action: e.target.value || undefined })}
        />
        <datalist id={actions}>
          {known.map((a) => (
            <option key={a} value={a} />
          ))}
        </datalist>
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
          <Button variant="ghost" size="sm" onClick={() => setFilter({})}>
            Clear
          </Button>
        )}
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
                    <span className="w-44 shrink-0 truncate font-mono text-xs max-sm:flex-1">
                      {e.action}
                    </span>
                    <span className="min-w-32 flex-1 truncate max-sm:order-last max-sm:basis-full max-sm:pl-6.5">
                      {e.actor.name}
                      <span className="text-muted-foreground">
                        {" "}
                        · {e.target.name ?? e.target.kind}
                      </span>
                    </span>
                    <Time at={e.at} className="text-xs" />
                  </summary>
                  <div className="space-y-2 bg-muted/50 px-4 pt-1 pb-3 pl-10">
                    <p className="text-xs text-muted-foreground">{fullTime(e.at)}</p>
                    {Object.keys(e.data).length > 0 && (
                      <pre className="max-h-60 overflow-auto font-mono text-xs leading-5 break-all whitespace-pre-wrap">
                        {JSON.stringify(e.data, null, 2)}
                      </pre>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" onClick={() => change({ actor: e.actor.id })}>
                        Only {e.actor.name}
                      </Button>
                      <Button size="sm" onClick={() => change({ action: e.action })}>
                        Only {e.action}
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
    <WebhookForm initial={hook.data.webhook?.url} close={close} />
  ) : (
    <Dialog open title="Audit webhook" onClose={close}>
      {hook.error ? <Failed error={hook.error} retry={hook.refetch} /> : <RowsLoading rows={2} />}
    </Dialog>
  );
}

function WebhookForm({ initial, close }: { initial: string | undefined; close: () => void }) {
  const [url, setUrl] = useState(initial ?? "");
  const [secret, setSecret] = useState("");
  const [removing, setRemoving] = useState(false);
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
      action="Save"
      onClose={close}
      run={async () => {
        await api.audit.webhook.$put({ json: { url, secret } });
        await saved("Audit webhook saved");
      }}
    >
      <Field label="Delivery URL" hint="Shift sends each audit entry here.">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            type="url"
            pattern="https://.*"
            placeholder="https://"
            value={url}
            maxLength={2048}
            onChange={(e) => setUrl(e.target.value)}
          />
        )}
      </Field>
      <Field
        label={initial ? "New signing secret" : "Signing secret"}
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
      {initial && (
        <Button variant="ghost" className="text-destructive!" onClick={() => setRemoving(true)}>
          Remove webhook
        </Button>
      )}
      <Confirm
        open={removing}
        onClose={() => setRemoving(false)}
        title="Stop audit delivery?"
        action="Remove webhook"
        run={async () => {
          await api.audit.webhook.$delete();
          await saved("Audit webhook removed");
        }}
      >
        The audit log stays in Shift.
      </Confirm>
    </FormDialog>
  );
}
