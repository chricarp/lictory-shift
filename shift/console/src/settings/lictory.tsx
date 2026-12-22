import type { LictoryConnection } from "@lictory/shift-contracts/lictory";
import type { Harness } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { Plug, Plus, X } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { ago, plural } from "../lib/format.ts";
import { harnessLabel } from "../lib/labels.ts";
import type { Tone } from "../lib/labels.ts";
import { client, queries, refreshSettings, useProjects } from "../lib/queries.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, Panel, TextInput, Toggle } from "../ui/form.tsx";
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
  const [connecting, setConnecting] = useState(false);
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
            Lictory hands work to this fleet, and keeps its reviews and merges.
          </Empty>
        </Panel>
      )}
      {connecting && <Connect onClose={() => setConnecting(false)} />}
    </>
  );
}

function Connection({ connection: c }: { connection: LictoryConnection }) {
  const projects = useProjects();
  const [asking, setAsking] = useState<"disconnect" | "reconnect" | null>(null);
  const off = c.health === "disconnected";
  const map = (projectId: string, mapped: boolean, done: string) =>
    act(async () => {
      await read(
        api.lictory.connections[":id"].mappings.$put({
          param: { id: c.id },
          json: { projectId, mapped },
        }),
      );
      await Promise.all([refreshSettings(), client.invalidateQueries({ queryKey: ["projects"] })]);
    }, done);
  const free = projects.list.filter(
    (p) => p.managedBy === "shift" && !p.archived && p.capabilities.includes("manageProject"),
  );
  return (
    <Panel
      title={c.name}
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
          {c.lastSeenAt
            ? ago(c.lastSeenAt) === "now"
              ? "Just now"
              : `${ago(c.lastSeenAt)} ago`
            : "Never"}
        </Fact>
        <Fact label="Organization">
          <span title={c.organizationId}>{c.organizationId}</span>
        </Fact>
        <Fact label="Offers">{off ? "Nothing" : `${plural(c.freeSlots, "free slot")}`}</Fact>
        <Fact label="Agents">
          {c.harnesses.map((h) => harnessLabel[h as Harness] ?? h).join(", ") || "None"}
        </Fact>
      </dl>
      <h3 className="px-4 pt-3 pb-1 text-xs font-semibold text-muted-foreground">
        Projects Lictory runs
      </h3>
      <ul>
        {c.mappings.map((m) => {
          const name = projects.byId(m.projectId)?.name ?? "Project";
          return (
            <Row key={m.projectId} title={name} meta={m.repository}>
              <IconButton
                label={`Give ${name} back to Shift`}
                onClick={() => map(m.projectId, false, `${name} is run by Shift again`)}
              >
                <X aria-hidden />
              </IconButton>
            </Row>
          );
        })}
        {!c.mappings.length && (
          <li className="px-4 pt-1 pb-4 text-muted-foreground">
            {c.autoMap ? "None yet. Matching projects join with their first work." : "None yet."}
          </li>
        )}
      </ul>
      {!off && free.length > 0 && (
        <div className="border-t px-4 py-3">
          <Select
            look="pill"
            icon={<Plus aria-hidden />}
            label="Add a project"
            placeholder="Add a project"
            value={null}
            onChange={(id: string) =>
              void map(id, true, `Lictory runs ${projects.byId(id)?.name ?? "the project"} now`)
            }
            options={free.map((p) => ({ value: p.id, label: p.name }))}
          />
        </div>
      )}
      <Confirm
        open={asking === "disconnect"}
        onClose={() => setAsking(null)}
        title={`Disconnect ${c.name}?`}
        action="Disconnect"
        run={async () => {
          await read(api.lictory.connections[":id"].disconnect.$post({ param: { id: c.id } }));
          await refreshSettings();
        }}
      >
        Its running work stops now. Projects stay with Lictory until you reconnect or give them
        back. Revoke the runner in Lictory too.
      </Confirm>
      {asking === "reconnect" && (
        <Reconnect id={c.id} name={c.name} onClose={() => setAsking(null)} />
      )}
    </Panel>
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
function Connect({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("Lictory");
  const [token, setToken] = useState("");
  const [autoMap, setAutoMap] = useState(true);
  return (
    <FormDialog
      title="Connect Lictory"
      action="Connect"
      onClose={onClose}
      run={async () => {
        await read(
          api.lictory.connections.$post({ json: { url: url.trim(), name, token, autoMap } }),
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
      <Field label="Name">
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
      <Toggle
        label="Let matching projects join"
        hint="Projects in Assist that everyone here sees, when Lictory has work for their repository."
        checked={autoMap}
        onChange={setAutoMap}
      />
    </FormDialog>
  );
}
