import type { LictoryConnection } from "@lictory/shift-contracts/lictory";
import type { Harness } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { Plug, Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, read } from "../lib/api.ts";
import { since } from "../lib/format.ts";
import { harnessLabel } from "../lib/labels.ts";
import type { Tone } from "../lib/labels.ts";
import { client, queries, refreshSettings, useProjects } from "../lib/queries.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, lines, Panel, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Fact, Row } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, Failed, Problem, RowsLoading } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";

const health: Record<LictoryConnection["health"], { label: string; tone: Tone }> = {
  connecting: { label: "Connecting", tone: "info" },
  online: { label: "Online", tone: "success" },
  offline: { label: "Offline", tone: "danger" },
  disconnected: { label: "Disconnected", tone: "neutral" },
};

export default function Lictory() {
  const { data, error, refetch } = useQuery(queries.lictory());
  const [filled] = useState(fromLictory);
  const [connecting, setConnecting] = useState(filled !== null);
  useEffect(() => {
    if (filled) history.replaceState(history.state, "", location.pathname + location.search);
  }, [filled]);
  if (!data) return error ? <Failed error={error} retry={refetch} /> : <RowsLoading rows={3} />;
  return (
    <>
      {data.map((c) => (
        <Connection key={c.id} connection={c} />
      ))}
      {data.length ? (
        <Button onClick={() => setConnecting(true)}>
          <Plus aria-hidden />
          Connect another
        </Button>
      ) : (
        <Panel>
          <Empty
            icon={<Plug />}
            title="Not connected to Lictory"
            action={<Button onClick={() => setConnecting(true)}>Connect</Button>}
          >
            Lictory hands work to these machines, and keeps its reviews and merges.
          </Empty>
        </Panel>
      )}
      {connecting && <Connect filled={filled} onClose={() => setConnecting(false)} />}
    </>
  );
}

function Connection({ connection: c }: { connection: LictoryConnection }) {
  const projects = useProjects();
  const [asking, setAsking] = useState<"disconnect" | "reconnect" | null>(null);
  const [allowing, setAllowing] = useState(false);
  const off = c.health === "disconnected";
  const name = c.organizationName ?? c.name;
  const manage = (projectId: string, managed: boolean, done: string) =>
    act(async () => {
      await read(
        api.lictory.connections[":id"].projects.$put({
          param: { id: c.id },
          json: { projectId, managed },
        }),
      );
      await Promise.all([refreshSettings(), client.invalidateQueries({ queryKey: ["projects"] })]);
    }, done);
  const free = projects.list.filter(
    (p) => p.managedBy === "shift" && !p.archived && p.capabilities.includes("manageProject"),
  );
  return (
    <Panel
      title={name}
      action={
        <>
          <Chip tone={health[c.health].tone}>{health[c.health].label}</Chip>
          {off ? (
            <Button size="sm" onClick={() => setAsking("reconnect")}>
              Reconnect
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive!"
              onClick={() => setAsking("disconnect")}
            >
              Disconnect
            </Button>
          )}
        </>
      }
    >
      {c.problem && <Problem className="border-b px-4 py-2.5">{c.problem}</Problem>}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 border-b p-4 sm:grid-cols-3">
        <Fact label="Server">{c.url.replace(/^https?:\/\//, "")}</Fact>
        <Fact label="Runner">{c.runnerName}</Fact>
        <Fact label="Last seen">
          {c.lastSeenAt ? since(c.lastSeenAt).replace(/^j/, "J") : "Never"}
        </Fact>
      </dl>
      <div className="flex items-start gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-xs font-semibold text-muted-foreground">Repositories</h3>
          {c.repositories ? (
            <ul className="mt-1 font-mono text-xs leading-5 wrap-anywhere">
              {c.repositories.map((r) => (
                <li key={r}>{r}</li>
              ))}
              {!c.repositories.length && <li className="font-sans">None. No work comes in.</li>}
            </ul>
          ) : (
            <p className="mt-1">Every one Lictory sends work for</p>
          )}
        </div>
        <Button size="sm" onClick={() => setAllowing(true)}>
          Edit
        </Button>
      </div>
      <h3 className={heading}>Agents Lictory can choose</h3>
      <ul className="border-b">
        {c.agents.map((a) => (
          <Row
            key={a.name}
            title={a.name}
            meta={
              <>
                {[harnessLabel[a.harness as Harness] ?? a.harness, a.model]
                  .filter(Boolean)
                  .join(" · ")}
                {a.wait && <span className="block text-warning">{a.wait.text}</span>}
              </>
            }
          />
        ))}
        {!c.agents.length && <li className="px-4 pt-1 pb-4 text-muted-foreground">None.</li>}
      </ul>
      <h3 className={heading}>Projects Lictory runs</h3>
      <ul>
        {c.projects.map((p) => (
          <Row key={p.id} title={p.name} meta={p.repository}>
            <IconButton
              label={`Give ${p.name} back to Shift`}
              onClick={() => manage(p.id, false, `${p.name} is run by Shift again`)}
            >
              <X aria-hidden />
            </IconButton>
          </Row>
        ))}
        {!c.projects.length && (
          <li className="px-4 pt-1 pb-4 text-muted-foreground">
            None yet. A project appears with its first work.
          </li>
        )}
      </ul>
      {!off && free.length > 0 && (
        <div className="border-t px-4 py-3">
          <Select
            look="pill"
            icon={<Plus aria-hidden />}
            label="Hand over a project"
            placeholder="Hand over a project"
            value={null}
            onChange={(id: string) =>
              void manage(id, true, `Lictory runs ${projects.byId(id)?.name ?? "the project"} now`)
            }
            options={free.map((p) => ({ value: p.id, label: p.name }))}
          />
        </div>
      )}
      <Confirm
        open={asking === "disconnect"}
        onClose={() => setAsking(null)}
        title={`Disconnect ${name}?`}
        action="Disconnect"
        run={async () => {
          await read(api.lictory.connections[":id"].disconnect.$post({ param: { id: c.id } }));
          await refreshSettings();
        }}
      >
        Its running work stops now. Projects stay with Lictory until you reconnect or give them
        back. Revoke the runner in Lictory too.
      </Confirm>
      {allowing && <Repositories connection={c} onClose={() => setAllowing(false)} />}
      {asking === "reconnect" && (
        <Reconnect id={c.id} name={name} onClose={() => setAsking(null)} />
      )}
    </Panel>
  );
}

const heading = "px-4 pt-3 pb-1 text-xs font-semibold text-muted-foreground";

/** Which repositories Lictory may send work for: all, or a list. */
function Allowed({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  return (
    <>
      <Toggle
        label="Only chosen repositories"
        checked={value !== null}
        onChange={(on) => onChange(on ? "" : null)}
      />
      {value !== null && (
        <Field label="Repositories" hint="One per line. github.com/acme/* allows all of acme.">
          {(wiring) => (
            <TextArea
              wiring={wiring}
              rows={4}
              spellCheck={false}
              className="font-mono text-xs!"
              placeholder="github.com/acme/web"
              value={value}
              onChange={(e) => onChange(e.target.value)}
            />
          )}
        </Field>
      )}
    </>
  );
}
function Repositories({
  connection: c,
  onClose,
}: {
  connection: LictoryConnection;
  onClose: () => void;
}) {
  const [allowed, setAllowed] = useState(c.repositories?.join("\n") ?? null);
  return (
    <FormDialog
      title="Repositories"
      action="Save"
      onClose={onClose}
      run={async () => {
        await read(
          api.lictory.connections[":id"].repositories.$put({
            param: { id: c.id },
            json: { repositories: allowed === null ? null : lines(allowed) },
          }),
        );
        await refreshSettings();
        onClose();
      }}
    >
      <Allowed value={allowed} onChange={setAllowed} />
    </FormDialog>
  );
}

const TokenField = ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
  <Field
    label="Runner token"
    hint="In Lictory: create a runner token for the organization. It works once."
  >
    {(wiring) => (
      <TextInput
        wiring={wiring}
        required
        type="password"
        autoComplete="off"
        maxLength={200}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    )}
  </Field>
);
function Reconnect({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const [token, setToken] = useState("");
  return (
    <FormDialog
      title={`Reconnect ${name}`}
      action="Reconnect"
      onClose={onClose}
      run={async () => {
        await read(
          api.lictory.connections[":id"].reconnect.$post({ param: { id }, json: { token } }),
        );
        await refreshSettings();
        onClose();
      }}
    >
      <TokenField value={token} onChange={setToken} />
    </FormDialog>
  );
}
/**
 * Lictory's link carries its address and a token that works once, after the #, so that no server on
 * the way sees them. They are only filled in: the person still connects.
 */
function fromLictory() {
  const given = new URLSearchParams(location.hash.slice(1));
  const [url, token] = [given.get("url"), given.get("token")];
  return url && token ? { url, token } : null;
}
function Connect({
  filled,
  onClose,
}: {
  filled: { url: string; token: string } | null;
  onClose: () => void;
}) {
  const [url, setUrl] = useState(filled?.url ?? "");
  const [name, setName] = useState("Lictory Shift");
  const [token, setToken] = useState(filled?.token ?? "");
  const [allowed, setAllowed] = useState<string | null>(null);
  return (
    <FormDialog
      title="Connect Lictory"
      action="Connect"
      onClose={onClose}
      run={async () => {
        await read(
          api.lictory.connections.$post({
            json: {
              url: url.trim(),
              name,
              token,
              repositories: allowed === null ? null : lines(allowed),
            },
          }),
        );
        await refreshSettings();
        onClose();
      }}
    >
      <Field label="Address">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            autoFocus
            type="url"
            spellCheck={false}
            placeholder="https://lictory.example.com"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        )}
      </Field>
      <TokenField value={token} onChange={setToken} />
      <Field label="Name in Lictory">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Allowed value={allowed} onChange={setAllowed} />
    </FormDialog>
  );
}
