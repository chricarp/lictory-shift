import type { LictoryConnection } from "@lictory/shift-contracts/lictory";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plug, Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, read } from "../lib/api.ts";
import { plural, since } from "../lib/format.ts";
import type { Tone } from "../lib/labels.ts";
import { client, queries, refreshSettings } from "../lib/queries.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, lines, Panel, TextArea, TextInput } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Row } from "../ui/rows.tsx";
import { Empty, Failed, Problem, RowsLoading } from "../ui/states.tsx";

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

type Repository = LictoryConnection["repositories"][number];
const saveList = async (id: string, repositories: string[]) => {
  await read(
    api.lictory.connections[":id"].repositories.$put({ param: { id }, json: { repositories } }),
  );
  await refresh();
};
const refresh = () =>
  Promise.all([refreshSettings(), client.invalidateQueries({ queryKey: ["projects"] })]);

function Connection({ connection: c }: { connection: LictoryConnection }) {
  const [asking, setAsking] = useState<"disconnect" | "reconnect" | "add" | null>(null);
  const [handing, setHanding] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<Repository | null>(null);
  const off = c.health === "disconnected";
  const listed = c.repositories.filter((r) => r.listed).map((r) => r.address);
  const without = (address: string) => listed.filter((one) => one !== address);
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
      <p className="border-b px-4 py-3 text-muted-foreground">
        {c.url.replace(/^https?:\/\//, "")}
        {c.lastSeenAt && ` · seen ${since(c.lastSeenAt)}`}
      </p>
      <div className="flex items-center justify-between gap-3 px-4 pt-3 pb-1">
        <h3 className={heading}>Repositories</h3>
        <Button size="sm" onClick={() => setAsking("add")}>
          <Plus aria-hidden />
          Add
        </Button>
      </div>
      <ul className="border-b">
        {c.repositories.map((r) => (
          <Row
            key={r.address}
            title={
              r.project ? (
                <Link to="/projects/$projectId" params={{ projectId: r.project.id }}>
                  {r.project.name}
                </Link>
              ) : (
                "Every repository here"
              )
            }
            meta={
              <>
                <span className="font-mono text-xs wrap-anywhere">{r.address}</span>
                {r.project?.managed === false && (
                  <span className="block text-warning">
                    Shift&rsquo;s own project. Lictory waits.
                  </span>
                )}
              </>
            }
          >
            {r.project?.managed === false && (
              <Button size="sm" onClick={() => setHanding(r.project)}>
                Hand over
              </Button>
            )}
            {r.listed && (
              <IconButton label={`Remove ${r.address}`} onClick={() => setRemoving(r)}>
                <X aria-hidden />
              </IconButton>
            )}
          </Row>
        ))}
        {!c.repositories.length && (
          <li className="px-4 pt-1 pb-4 text-muted-foreground">
            None. Only sessions without a repository run here.
          </li>
        )}
      </ul>
      <h3 className={`${heading} px-4 pt-3 pb-1`}>Agents</h3>
      <ul>
        {c.agents.map((a) => (
          <Row
            key={a.id}
            title={a.name}
            meta={
              <>
                {[a.harness, a.model].filter(Boolean).join(" · ")}
                {a.wait && <span className="block text-warning">{a.wait.text}</span>}
              </>
            }
          />
        ))}
        {!c.agents.length && <li className="px-4 pt-1 pb-4 text-muted-foreground">None.</li>}
      </ul>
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
        Its running work stops now. Its projects wait until you reconnect.
      </Confirm>
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.address}?`}
        action="Remove"
        run={() => saveList(c.id, without(removing!.address))}
      >
        Lictory&rsquo;s work there stops, is saved and goes back to its queue. Its projects are
        Shift&rsquo;s own again.
      </Confirm>
      {handing && <HandOver id={c.id} project={handing} onClose={() => setHanding(null)} />}
      {asking === "add" && <Add id={c.id} listed={listed} onClose={() => setAsking(null)} />}
      {asking === "reconnect" && (
        <Reconnect id={c.id} name={c.name} onClose={() => setAsking(null)} />
      )}
    </Panel>
  );
}

const heading = "text-xs font-semibold text-muted-foreground";

/** Says what of the project's own stops, so that nobody finds out from a schedule that did not run. */
function HandOver({
  id,
  project,
  onClose,
}: {
  id: string;
  project: { id: string; name: string };
  onClose: () => void;
}) {
  const { data: detail } = useQuery(queries.project(project.id));
  const { data: schedules } = useQuery(queries.schedules(project.id));
  const { data: triggers } = useQuery(queries.triggers(project.id));
  const { data: open } = useQuery(
    queries.jobs({ projectId: project.id, changes: ["open", "merging"], limit: 100 }),
  );
  const { mergeBy, intake } = detail?.effectivePolicy ?? {};
  const stops = [
    schedules?.length && plural(schedules.length, "schedule"),
    triggers?.length && plural(triggers.length, "trigger"),
    intake?.enabled &&
      intake.labels.length &&
      `jobs from issues labeled ${intake.labels.join(", ")}`,
    mergeBy === "shift" && "automatic merges for new work",
  ].filter((one) => !!one);
  return (
    <Confirm
      open
      variant="primary"
      onClose={onClose}
      title={`Hand ${project.name} over to Lictory?`}
      action="Hand over"
      run={async () => {
        await read(
          api.lictory.connections[":id"].projects.$post({
            param: { id },
            json: { projectId: project.id },
          }),
        );
        await refresh();
      }}
    >
      New work comes from Lictory alone.
      {stops.length > 0 && ` This stops: ${stops.join(", ")}.`}
      {!!open?.jobs.length &&
        ` ${plural(open.jobs.length, "open change")} can still be reviewed and merged here.`}
    </Confirm>
  );
}

function RepositoryField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field label="Repositories" hint="One per line. github.com/acme/* is all of acme's.">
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
  );
}
function Add({ id, listed, onClose }: { id: string; listed: string[]; onClose: () => void }) {
  const [added, setAdded] = useState("");
  return (
    <FormDialog
      title="Add repositories"
      action="Add"
      ready={added.trim() !== ""}
      onClose={onClose}
      run={async () => {
        await saveList(id, [...listed, ...lines(added)]);
        onClose();
      }}
    >
      <RepositoryField value={added} onChange={setAdded} />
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
  const [at, setAt] = useState(filled ?? { url: "", token: "" });
  const [found, setFound] = useState<{ organizationName: string } | null>(null);
  const [allowed, setAllowed] = useState("");
  const change = (patch: Partial<typeof at>) => {
    setAt({ ...at, ...patch });
    setFound(null);
  };
  /** Shows whom the token is from, and what is linked there, before anything is connected. */
  const check = async ({ url, token }: typeof at) => {
    const json = { url: url.trim(), token };
    const answer = await read(api.lictory.connections.check.$post({ json }));
    setAllowed(answer.repositories.join("\n"));
    setFound(answer);
  };
  // What Lictory's link filled in is checked at once. A refusal shows when the person goes on.
  useEffect(() => {
    if (filled) void check(filled).catch(() => {});
  }, [filled]);
  return (
    <FormDialog
      title={found ? `Connect ${found.organizationName}` : "Connect Lictory"}
      action={found ? "Connect" : "Continue"}
      onClose={onClose}
      run={async () => {
        if (!found) return check(at);
        await read(
          api.lictory.connections.$post({
            json: { url: at.url.trim(), token: at.token, repositories: lines(allowed) },
          }),
        );
        await refresh();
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
            value={at.url}
            onChange={(e) => change({ url: e.target.value })}
          />
        )}
      </Field>
      <TokenField value={at.token} onChange={(token) => change({ token })} />
      {found && <RepositoryField value={allowed} onChange={setAllowed} />}
    </FormDialog>
  );
}
