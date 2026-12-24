import type { AgentStep, AgentVersionsView } from "@lictory/shift-contracts";
import type { CodingTool } from "@lictory/shift-contracts/profiles";
import { Link } from "@tanstack/react-router";
import { Ellipsis, LoaderCircle, Pin, Power, RefreshCw, Server, Undo2, Wand } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { plural, since, visibleText } from "../lib/format.ts";
import { codingToolLabel } from "../lib/labels.ts";
import { usePhone } from "../lib/media.ts";
import { useMe } from "../lib/session.ts";
import { Column, Page } from "../shell/page.tsx";
import { Chip, Tooltip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Find, MANY } from "../ui/find.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Field, Panel, TextInput } from "../ui/form.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { refreshFleet, useFleet, type Node } from "./fleet.tsx";
import { Dot, FleetTabs } from "./parts.tsx";
import { SignInFromLink, SignIns, SignInSummary } from "./sign-ins.tsx";
import { due, goesFirst, rollout } from "./versions.ts";

const PAGE = 25;

/** What every machine has of every coding agent: its version, and who is signed in. */
export function AgentsPage() {
  const { can } = useMe();
  const { data, error, refetch } = useFleet();
  const wide = !usePhone();
  const [term, setTerm] = useState("");
  const [most, setMost] = useState(PAGE);
  const [registry, setRegistry] = useState(false);
  const [checking, setChecking] = useState(false);
  const manage = can("manageFleet");
  const wanted = term.trim().toLowerCase();
  const found = (data?.machines ?? []).filter(
    (n) => !wanted || `${n.name} ${n.machine.hostname}`.toLowerCase().includes(wanted),
  );
  // What needs a person stands above what works.
  const broken = (n: Node) => Number(n.agents.some((a) => a.state === "failed"));
  const sorted = found.toSorted(
    (a, b) => broken(b) - broken(a) || a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  const shown = sorted.slice(0, most);
  const check = async () => {
    setChecking(true);
    await act(async () => {
      await read(api.machines.agents.check.$post());
      await refreshFleet();
    });
    setChecking(false);
  };
  return (
    <Page
      title="Agents"
      toolbar={<FleetTabs />}
      actions={
        data && (
          <>
            {can("manageOrganization") && (
              <Menu
                trigger={
                  <IconButton label="More actions">
                    <Ellipsis aria-hidden />
                  </IconButton>
                }
              >
                <MenuItem icon={<Server aria-hidden />} onSelect={() => setRegistry(true)}>
                  npm registry
                </MenuItem>
              </Menu>
            )}
            {manage && (
              <Button onClick={check} busy={checking}>
                <RefreshCw aria-hidden />
                Check now
              </Button>
            )}
          </>
        )
      }
    >
      {!data ? (
        error ? (
          <Failed error={error} retry={refetch} />
        ) : (
          <RowsLoading label="Loading agents" />
        )
      ) : (
        <Column wide="all">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <Summary agents={data.agents} machines={data.machines} />
            <SignInSummary />
            {data.machines.length > MANY && (
              <Find label="Find a machine" value={term} onChange={setTerm} />
            )}
          </div>
          {wide ? (
            <div className="overflow-x-auto rounded-xl border bg-card">
              <table className="w-full min-w-4xl table-fixed text-left">
                <thead>
                  <tr className="border-b align-top">
                    <th scope="col" className="w-44 px-4 py-3 font-medium">
                      Machine
                    </th>
                    {data.agents.map((agent) => (
                      <th key={agent.id} scope="col" className="px-3 py-3 font-normal">
                        <Version agent={agent} machines={data.machines} manage={manage} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((n) => (
                    <tr key={n.id} className="border-b align-top last:border-b-0">
                      <th scope="row" className="px-4 py-2.5 font-medium">
                        <Name node={n} />
                      </th>
                      {data.agents.map(({ id }) => (
                        <td key={id} className="px-3 py-2.5">
                          <Cell node={n} tool={id} />
                          <SignIns node={n} tool={id} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <>
              <Panel title="Versions">
                <ul>
                  {data.agents.map((agent) => (
                    <li key={agent.id} className="border-b px-4 py-3 last:border-b-0">
                      <Version agent={agent} machines={data.machines} manage={manage} />
                    </li>
                  ))}
                </ul>
              </Panel>
              {shown.map((n) => (
                <Panel key={n.id}>
                  <h2 className="border-b px-4 py-2.5 font-medium">
                    <Name node={n} />
                  </h2>
                  <ul>
                    {data.agents.map(({ id }) => (
                      <li key={id} className="border-b px-4 py-2 last:border-b-0">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                          <p>{codingToolLabel[id]}</p>
                          <Cell node={n} tool={id} />
                        </div>
                        <SignIns node={n} tool={id} />
                      </li>
                    ))}
                  </ul>
                </Panel>
              ))}
            </>
          )}
          {!data.machines.length && (
            <Empty icon={<Server />} title="No machines yet">
              A machine installs the agents when it joins.
            </Empty>
          )}
          {wanted && !found.length && (
            <p className="py-8 text-center text-muted-foreground">No machine has this name.</p>
          )}
          {sorted.length > most && (
            <div className="flex justify-center">
              <Button size="sm" onClick={() => setMost(most + PAGE)}>
                Show {Math.min(PAGE, sorted.length - most)} of {sorted.length - most} more
              </Button>
            </div>
          )}
        </Column>
      )}
      <SignInFromLink />
      {registry && data && <Registry address={data.registry} onClose={() => setRegistry(false)} />}
    </Page>
  );
}

type Fleet = NonNullable<ReturnType<typeof useFleet>["data"]>;

/** Whether anything is left to do, in one line. */
function Summary({ agents, machines }: Pick<Fleet, "agents" | "machines">) {
  const all = machines.flatMap((n) => n.agents);
  const failed = agents.filter((a) => a.stopped).length;
  const updates = agents.filter((a) => due(a) && !a.stopped).length;
  const moving = machines.filter((n) => n.agents.some((a) => a.state === "installing")).length;
  const waiting = machines.filter((n) => n.agents.some((a) => a.state === "waiting")).length;
  const checked = agents.map((a) => a.checkedAt).filter((at) => at !== null);
  const problem = agents.find((a) => a.problem)?.problem;
  const parts = [
    failed > 0 && `${plural(failed, "update")} failed`,
    moving > 0 && `${plural(moving, "machine")} updating`,
    waiting > 0 && `${plural(waiting, "machine")} waiting`,
    updates > 0 && `${plural(updates, "newer version")}`,
  ].filter(Boolean);
  return (
    <p className="text-muted-foreground md:mr-auto">
      <strong className="font-medium text-foreground">
        {parts.length
          ? parts.join(" · ")
          : all.some((a) => a.version)
            ? "Everything is current"
            : "Nothing installed"}
      </strong>
      {checked.length > 0 && ` · checked ${since(checked.toSorted()[0]!)}`}
      {problem && <span className="text-destructive"> · {visibleText(problem)}</span>}
    </p>
  );
}

const Name = ({ node }: { node: Node }) => (
  <span className="flex items-baseline gap-2">
    <Dot node={node} />
    <Link
      to="/machines/$nodeId"
      params={{ nodeId: node.id }}
      className="min-w-0 rounded-sm wrap-anywhere hover:underline"
    >
      {node.name}
    </Link>
    {!node.online && <span className="sr-only">Offline</span>}
  </span>
);

const modeLabel = { held: "Held", fixed: "Fixed", off: "Off" } as const;

/** One coding agent for the whole organization: what it wants, what is newer, and what to press. */
function Version({
  agent,
  machines,
  manage,
}: {
  agent: AgentVersionsView;
  machines: readonly Node[];
  manage: boolean;
}) {
  const { id, mode, version, back, stopped } = agent;
  const wide = !usePhone();
  const [asking, setAsking] = useState<"fix" | "off" | null>(null);
  const label = codingToolLabel[id];
  const step = async (input: AgentStep) => {
    await read(api.machines.agents[":tool"].$post({ param: { tool: id }, json: input }));
    await refreshFleet();
  };
  const { have, of } = rollout(machines, id, version);
  const next = due(agent);
  const first = goesFirst(machines, id);
  const menu = manage && (
    <Menu
      trigger={
        <IconButton label={`Actions for ${label}`} className="-my-1 -mr-1 ml-auto">
          <Ellipsis aria-hidden />
        </IconButton>
      }
    >
      {back && (
        <MenuItem
          icon={<Undo2 aria-hidden />}
          onSelect={() => act(() => step({ step: "back" }), `New jobs get ${label} ${back}`)}
        >
          Go back to {back}
        </MenuItem>
      )}
      {mode !== "automatic" && (
        <MenuItem
          icon={<Wand aria-hidden />}
          onSelect={() => act(() => step({ step: "automatic" }), `${label} updates by itself`)}
        >
          {mode === "off" ? "Turn on" : "Update by itself"}
        </MenuItem>
      )}
      {agent.choices.length > 0 && (
        <MenuItem icon={<Pin aria-hidden />} onSelect={() => setAsking("fix")}>
          Fix a version
        </MenuItem>
      )}
      {mode !== "off" && (
        <>
          <MenuLine />
          <MenuItem danger icon={<Power aria-hidden />} onSelect={() => setAsking("off")}>
            Turn off
          </MenuItem>
        </>
      )}
    </Menu>
  );
  const button = next && manage && (
    <Button
      size="sm"
      onClick={() => act(() => step({ step: "update" }), `${label} updates to ${next}`)}
    >
      {stopped?.version === next ? "Try again" : `Update to ${next}`}
    </Button>
  );
  const about = (
    <>
      <p className="flex flex-wrap items-center gap-x-1.5 tabular-nums">
        {mode !== "off" && (version ?? <span className="text-muted-foreground">Unknown</span>)}
        {version && of > 0 && have < of && (
          <span className="text-muted-foreground">
            on {have} of {of}
          </span>
        )}
        {mode !== "automatic" && <Chip>{modeLabel[mode]}</Chip>}
      </p>
      {first && (
        <p className="text-xs text-muted-foreground">
          {first} first. The rest follow after a job there, or in an hour.
        </p>
      )}
      {stopped && (
        <p className="text-xs text-destructive">
          <Tooltip label={visibleText(stopped.reason)}>
            <Link
              to="/machines/$nodeId"
              params={{ nodeId: stopped.nodeId }}
              className="rounded-sm wrap-anywhere hover:underline"
            >
              {stopped.version} failed on {stopped.machine}
            </Link>
          </Tooltip>
        </p>
      )}
    </>
  );
  return (
    <>
      {wide ? (
        <div className="space-y-1">
          <div className="flex min-h-6 items-center gap-2">
            <span className="min-w-0 truncate font-medium">{label}</span>
            {menu}
          </div>
          {about}
          {button}
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="font-medium">{label}</p>
            {about}
          </div>
          {button}
          {menu}
        </div>
      )}
      {asking === "fix" && (
        <Fix
          label={label}
          choices={agent.choices}
          version={version}
          run={(v) => step({ step: "fix", version: v })}
          onClose={() => setAsking(null)}
        />
      )}
      <Confirm
        open={asking === "off"}
        onClose={() => setAsking(null)}
        title={`Turn ${label} off?`}
        action="Turn off"
        run={() => step({ step: "off" })}
      >
        Its jobs wait until it is on again. Running ones finish.
      </Confirm>
    </>
  );
}

function Fix({
  label,
  choices,
  version,
  run,
  onClose,
}: {
  label: string;
  choices: readonly string[];
  version: string | null;
  run: (version: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState(version ?? choices[0]!);
  return (
    <FormDialog
      title={`Fix ${label}`}
      action="Fix version"
      about={chosen}
      run={async () => {
        await run(chosen);
        onClose();
      }}
      onClose={onClose}
    >
      <Field
        label="Version"
        hint="One machine tries a new one first. It stays until somebody changes it."
      >
        {(wiring) => (
          <Select
            {...wiring}
            value={chosen}
            onChange={setChosen}
            options={[...new Set([...choices, chosen])].map((v) => ({ value: v, label: v }))}
          />
        )}
      </Field>
    </FormDialog>
  );
}

function Registry({ address, onClose }: { address: string; onClose: () => void }) {
  const [value, setValue] = useState(address);
  return (
    <FormDialog
      title="npm registry"
      action="Save"
      about={value}
      run={async () => {
        const agentRegistry = value.trim() || null;
        await read(api.organization.settings.$patch({ json: { agentRegistry } }));
        await read(api.machines.agents.check.$post());
        await refreshFleet();
        onClose();
      }}
      onClose={onClose}
    >
      <Field
        label="Address"
        hint="Agents come from here. The hub and every machine must reach it. Empty: the public one."
      >
        {(wiring) => (
          <TextInput
            wiring={wiring}
            type="url"
            placeholder="https://registry.npmjs.org"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}

/** One agent on one machine. What is as it should be is only its version. */
export function Cell({ node, tool }: { node: Node; tool: CodingTool }) {
  const its = node.agents.find((a) => a.id === tool);
  if (!its || its.state === "none") return <p className="text-muted-foreground">Not installed</p>;
  if (its.state === "off") return <p className="text-muted-foreground">Off</p>;
  return (
    <div className="tabular-nums max-md:text-right">
      {its.version && <p>{its.version}</p>}
      {its.state === "image" && <p className="text-xs text-muted-foreground">From the image</p>}
      {its.state === "waiting" && (
        <p className="text-xs text-muted-foreground">
          {its.next} {its.first ? `after ${its.first}` : "waits"}
        </p>
      )}
      {its.state === "installing" && (
        <p className="flex items-center gap-1 text-xs text-muted-foreground max-md:justify-end">
          <LoaderCircle className="size-3 animate-spin" aria-hidden />
          Installing {its.next}
        </p>
      )}
      {its.state === "failed" && (
        <p className="text-xs text-destructive">
          <Tooltip label={visibleText(its.error ?? "Failed")}>
            <button type="button" className="rounded-sm text-left">
              {its.next ?? its.version} failed
            </button>
          </Tooltip>
        </p>
      )}
    </div>
  );
}
