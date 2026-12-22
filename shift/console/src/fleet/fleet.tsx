import {
  nodeReaches,
  nodeReachOf,
  type NodeState,
  type OrganizationRole,
} from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import {
  Ban,
  CirclePause,
  CirclePlay,
  Copy,
  Ellipsis,
  LoaderCircle,
  OctagonX,
  Pencil,
  Plus,
  Server,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { gigabytes, plural } from "../lib/format.ts";
import { harnessLabel, nodeStateLabel } from "../lib/labels.ts";
import { client, queries, useProjects, type Fleet } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { useNewOnArrival } from "../shell/arrival.ts";
import { Column, Page } from "../shell/page.tsx";
import { Chip, Time, Tooltip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Panel } from "../ui/form.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { act, copy, toast } from "../ui/toast.tsx";
import { AddNode, EditNode, EditPool } from "./dialogs.tsx";
import { repairCommand, versionState, type VersionState } from "./versions.ts";

export type Node = Fleet["nodes"][number];
export type Pool = Fleet["pools"][number];
export const refreshFleet = () => client.invalidateQueries({ queryKey: ["fleet"] });

export function FleetPage() {
  const { can } = useMe();
  const manage = can("manageFleet");
  const { data, error, refetch } = useQuery({
    ...queries.fleet(),
    refetchInterval: 15000,
    refetchOnWindowFocus: "always",
  });
  const [adding, setAdding] = useState<string | null>(null);
  const [pool, setPool] = useState<Pool | "new" | null>(null);
  const [stopping, setStopping] = useState(false);
  const online = data?.nodes.filter((n) => n.online) ?? [];
  const slots = online
    .filter((n) => n.state === "active" && !n.refusing)
    .reduce((sum, n) => sum + n.machine.slots, 0);
  const running = online.filter((n) => n.state === "active").reduce((sum, n) => sum + n.running, 0);
  const behind = data?.nodes.filter((n) => versionState(n, data.release)).length ?? 0;
  const defaultPool = data?.pools.find((p) => p.isDefault);
  useNewOnArrival(() => setAdding(defaultPool!.id), manage && defaultPool !== undefined);
  return (
    <Page
      title="Fleet"
      actions={
        <>
          {can("manageOrganization") && (
            <Button
              variant="ghost"
              className="text-destructive! max-sm:px-2.5"
              onClick={() => setStopping(true)}
            >
              <OctagonX aria-hidden />
              <span className="max-sm:sr-only">Stop everything</span>
            </Button>
          )}
          {manage && (
            <Button className="max-sm:hidden" onClick={() => setPool("new")}>
              New pool
            </Button>
          )}
          {manage && defaultPool && (
            <Button variant="primary" onClick={() => setAdding(defaultPool.id)}>
              <Plus aria-hidden />
              Add machine
            </Button>
          )}
        </>
      }
    >
      {!data ? (
        error ? (
          <Failed error={error} retry={refetch} />
        ) : (
          <RowsLoading label="Loading the fleet" />
        )
      ) : (
        <Column wide>
          <p className="text-muted-foreground empty:hidden">
            {data.nodes.length > 0 && (
              <strong className="font-medium text-foreground">
                {online.length} of {plural(data.nodes.length, "machine")} online
              </strong>
            )}
            {slots > 0 && ` · ${running} of ${plural(slots, "slot")} in use`}
            {behind > 0 && ` · ${behind} not on version ${data.release}`}
          </p>
          {can("manageOrganization") && <FailedDeliveries />}
          {data.pools.map((p) => (
            <PoolPanel
              key={p.id}
              pool={p}
              nodes={data.nodes.filter((n) => n.poolId === p.id)}
              pools={data.pools}
              release={data.release}
              manage={manage}
              onAdd={() => setAdding(p.id)}
              onEdit={() => setPool(p)}
            />
          ))}
        </Column>
      )}
      {adding && data && (
        <AddNode
          poolId={adding}
          pools={data.pools}
          nodes={data.nodes}
          release={data.release}
          onClose={() => setAdding(null)}
        />
      )}
      {pool && <EditPool pool={pool === "new" ? null : pool} onClose={() => setPool(null)} />}
      <Confirm
        open={stopping}
        onClose={() => setStopping(false)}
        title="Stop everything?"
        action="Stop everything"
        typed="stop"
        run={async () => {
          const { projects, jobs } = await read(api.stop.$post());
          await client.invalidateQueries();
          toast(
            `Stopped ${plural(jobs, "job")} and paused ${plural(projects, "project")}. Resume from Projects.`,
          );
        }}
      >
        Running jobs are canceled. Resume each paused project from Projects. Queued jobs will start
        again.
      </Confirm>
    </Page>
  );
}

function PoolPanel({
  pool,
  nodes,
  pools,
  release,
  manage,
  onAdd,
  onEdit,
}: {
  pool: Pool;
  nodes: readonly Node[];
  pools: readonly Pool[];
  release: string | null;
  manage: boolean;
  onAdd: () => void;
  onEdit: () => void;
}) {
  const projects = useProjects();
  const [removing, setRemoving] = useState(false);
  const names = pool.projectIds?.map((id) => projects.byId(id)?.name ?? "a project you cannot see");
  return (
    <Panel
      title={pool.name}
      action={
        <>
          {pool.isDefault && pool.name !== "Default" && <Chip>Default</Chip>}
          {names && (
            <Tooltip label={names.length ? names.join(", ") : "No project may run here"}>
              <button type="button" className="rounded-sm">
                <Chip>
                  {names.length ? `Only ${plural(names.length, "project")}` : "No projects"}
                </Chip>
              </button>
            </Tooltip>
          )}
          {manage && (
            <Menu
              trigger={
                <IconButton label={`Actions for ${pool.name}`} className="-mr-2">
                  <Ellipsis aria-hidden />
                </IconButton>
              }
            >
              <MenuItem icon={<Plus aria-hidden />} onSelect={onAdd}>
                Add machine
              </MenuItem>
              <MenuItem icon={<Pencil aria-hidden />} onSelect={onEdit}>
                Edit
              </MenuItem>
              {!pool.isDefault && (
                <>
                  <MenuLine />
                  <MenuItem danger icon={<Trash2 aria-hidden />} onSelect={() => setRemoving(true)}>
                    Remove
                  </MenuItem>
                </>
              )}
            </Menu>
          )}
        </>
      }
    >
      {nodes.length ? (
        <ul>
          {nodes.map((n) => (
            <NodeRow key={n.id} node={n} pools={pools} release={release} manage={manage} />
          ))}
        </ul>
      ) : pool.isDefault && manage ? (
        <Empty
          icon={<Server />}
          title="No machines yet"
          action={<Button onClick={onAdd}>Add machine</Button>}
        >
          Jobs wait until a machine joins.
        </Empty>
      ) : (
        <p className="px-4 py-5 text-muted-foreground">No machines.</p>
      )}
      <Confirm
        open={removing}
        onClose={() => setRemoving(false)}
        title={`Remove ${pool.name}?`}
        action="Remove pool"
        run={async () => {
          await read(api.pools[":id"].$delete({ param: { id: pool.id } }));
          await refreshFleet();
        }}
      />
    </Panel>
  );
}

const stateTone = {
  active: "success",
  draining: "attention",
  quarantined: "danger",
  removed: "neutral",
} as const;
/** A machine gets only code that whoever let it in may read. */
const reachChip = {
  none: { label: "Waits for an administrator", about: "It gets no code before one allows it." },
  organization: { label: "No private projects", about: "Only an owner can allow them." },
} as const;
const versionChip: Record<
  NonNullable<VersionState>,
  { label: string; tone: "neutral" | "attention" | "danger"; about: string }
> = {
  updating: {
    label: "Updating",
    tone: "neutral",
    about: "It gets the new version ready, finishes or hands over its jobs, and starts again.",
  },
  pending: {
    label: "Update waiting",
    tone: "neutral",
    about: "Nodes of a pool update one after another.",
  },
  outdated: {
    label: "Outdated",
    tone: "attention",
    about: "It does not update by itself now. Run the update command on the machine.",
  },
  failed: { label: "Update failed", tone: "danger", about: "It went back to the version before." },
};
function NodeRow({
  node,
  pools,
  release,
  manage,
}: {
  node: Node;
  pools: readonly Pool[];
  release: string | null;
  manage: boolean;
}) {
  const [asking, setAsking] = useState<"quarantine" | "remove" | null>(null);
  const [editing, setEditing] = useState(false);
  const { me } = useMe();
  const mine = me ? nodeReachOf(me.organization.role as OrganizationRole) : "none";
  const { machine } = node;
  const state: NodeState = node.state;
  const take = (step: "drain" | "resume" | "quarantine" | "remove", done?: string) =>
    act(async () => {
      await read(api.nodes[":id"].steps.$post({ param: { id: node.id }, json: { step } }));
      await refreshFleet();
    }, done);
  const behind = versionState(node, release);
  const share = Math.min(1, node.running / machine.slots);
  const has = (step: Node["steps"][number]) => manage && node.steps.includes(step);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 border-b px-4 py-3 last:border-b-0 xl:grid-cols-[minmax(0,1.3fr)_8.5rem_minmax(0,1.4fr)_9.5rem_5rem]">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 pl-4">
          <span
            className={cn(
              "-ml-4 size-2 shrink-0 rounded-full",
              node.online && node.refusing ? "bg-warning" : node.online ? "bg-success" : "bg-input",
            )}
            aria-hidden
          />
          <span className="min-w-0 wrap-anywhere font-medium">{node.name}</span>
          {node.online && node.refusing ? (
            <Chip>Refusing work</Chip>
          ) : node.online ? (
            <span className="sr-only">Online</span>
          ) : (
            <Chip>Offline</Chip>
          )}
          {node.reach !== "private" && (
            <Tooltip label={reachChip[node.reach].about}>
              <button
                aria-description={reachChip[node.reach].about}
                type="button"
                className="rounded-sm"
              >
                <Chip tone={node.reach === "none" ? "attention" : "neutral"}>
                  {reachChip[node.reach].label}
                </Chip>
              </button>
            </Tooltip>
          )}
          {state !== "active" && <Chip tone={stateTone[state]}>{nodeStateLabel[state]}</Chip>}
          {behind && (
            <Tooltip label={versionChip[behind].about}>
              <button
                aria-description={versionChip[behind].about}
                type="button"
                className="rounded-sm"
              >
                <Chip
                  tone={versionChip[behind].tone}
                  icon={
                    behind === "updating" && <LoaderCircle className="animate-spin" aria-hidden />
                  }
                >
                  {versionChip[behind].label}
                </Chip>
              </button>
            </Tooltip>
          )}
        </p>
        <p className="mt-0.5 truncate pl-4 text-xs text-muted-foreground">
          {machine.hostname !== node.name && `${machine.hostname} · `}
          {machine.os} {machine.arch} · {machine.version}
        </p>
      </div>
      <div className="max-xl:order-4 max-xl:col-span-2 max-xl:pl-4">
        <div
          role="meter"
          aria-label={`Load of ${node.name}`}
          aria-valuemin={0}
          aria-valuemax={machine.slots}
          aria-valuenow={node.running}
          className="h-1.5 max-w-40 overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn("h-full rounded-full", share === 1 ? "bg-warning" : "bg-ring")}
            style={{ width: `${share * 100}%` }}
          />
        </div>
        <p className="mt-1 text-xs text-muted-foreground tabular-nums">
          {node.running} of {plural(machine.slots, "slot")}
        </p>
      </div>
      <p className="min-w-0 text-xs text-muted-foreground max-xl:order-5 max-xl:col-span-2 max-xl:pl-4">
        {machine.harnesses.length
          ? machine.harnesses
              .map((h) => `${harnessLabel[h.id]}${h.version ? ` ${h.version}` : ""}`)
              .join(", ")
          : "No agents installed"}
      </p>
      <p className="text-xs text-muted-foreground tabular-nums max-xl:order-6 max-xl:col-span-2 max-xl:pl-4">
        {node.online && (
          <>
            <span className="xl:block">{gigabytes(machine.freeMemoryMb)} memory free</span>
            <span className="xl:hidden"> · </span>
            <span className="xl:block">{gigabytes(machine.freeDiskMb)} disk free</span>
          </>
        )}
      </p>
      <div className="flex items-center justify-end gap-1.5 max-xl:order-2">
        {!node.online && <Time at={node.lastSeenAt} className="text-xs" />}
        {manage && (
          <Menu
            trigger={
              <IconButton label={`Actions for ${node.name}`} className="-mr-2">
                <Ellipsis aria-hidden />
              </IconButton>
            }
          >
            {nodeReaches.indexOf(mine) > nodeReaches.indexOf(node.reach) && (
              <MenuItem
                icon={<ShieldCheck aria-hidden />}
                onSelect={() =>
                  act(
                    async () => {
                      await read(api.nodes[":id"].admit.$post({ param: { id: node.id } }));
                      await refreshFleet();
                    },
                    mine === "private"
                      ? `${node.name} may run every project`
                      : `${node.name} may run every project that is not private`,
                  )
                }
              >
                {mine === "private" ? "Allow every project" : "Allow projects"}
              </MenuItem>
            )}
            {has("resume") && (
              <MenuItem
                icon={<CirclePlay aria-hidden />}
                onSelect={() => take("resume", `${node.name} can take work when online`)}
              >
                Resume
              </MenuItem>
            )}
            {has("drain") && (
              <MenuItem
                icon={<CirclePause aria-hidden />}
                onSelect={() => take("drain", `${node.name} finishes its jobs and takes no more`)}
              >
                Drain
              </MenuItem>
            )}
            {(behind === "outdated" || behind === "failed") && (
              <MenuItem
                icon={<Copy aria-hidden />}
                onSelect={() =>
                  copy(
                    repairCommand(location.origin),
                    `Copied. Run it on ${machine.hostname} to update the machine.`,
                  )
                }
              >
                Copy update command
              </MenuItem>
            )}
            <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(true)}>
              Edit
            </MenuItem>
            <MenuLine />
            {has("quarantine") && (
              <MenuItem danger icon={<Ban aria-hidden />} onSelect={() => setAsking("quarantine")}>
                Quarantine
              </MenuItem>
            )}
            {has("remove") && (
              <MenuItem danger icon={<Trash2 aria-hidden />} onSelect={() => setAsking("remove")}>
                Remove
              </MenuItem>
            )}
          </Menu>
        )}
      </div>
      {behind === "failed" && (
        <p className="col-span-full pl-4 text-xs text-destructive max-xl:order-7">
          Version {release} did not come up here, so the one before runs again. The other machines
          of the pool stay on theirs until you update this one by hand, quarantine or remove it.
        </p>
      )}
      {node.lastError && (
        <p className="col-span-full flex gap-2 pl-4 text-xs text-destructive max-xl:order-7">
          <span className="min-w-0 break-words">{node.lastError.message}</span>
          <Time at={node.lastError.at} />
        </p>
      )}
      {editing && <EditNode node={node} pools={pools} onClose={() => setEditing(false)} />}
      <Confirm
        open={asking !== null}
        onClose={() => setAsking(null)}
        title={asking === "remove" ? `Remove ${node.name}?` : `Quarantine ${node.name}?`}
        action={asking === "remove" ? "Remove machine" : "Quarantine"}
        run={async () => {
          await read(
            api.nodes[":id"].steps.$post({ param: { id: node.id }, json: { step: asking! } }),
          );
          await refreshFleet();
        }}
      >
        {node.running > 0
          ? `Its ${plural(node.running, "job")} ${node.running === 1 ? "stops" : "stop"} now and ${node.running === 1 ? "continues" : "continue"} on another node. `
          : ""}
        {asking === "remove"
          ? "It must join again to come back."
          : "It takes no work until you resume it."}
      </Confirm>
    </li>
  );
}

function FailedDeliveries() {
  const { data, error, refetch } = useQuery({
    queryKey: ["deliveries"],
    queryFn: () => read(api.deliveries.$get()),
    refetchInterval: 15000,
  });
  if (error) return <Failed error={error} retry={refetch} />;
  if (!data?.failed.length) return null;
  return (
    <Panel title="Failed deliveries">
      <ul>
        {data.failed.map((row) => (
          <li
            key={row.id}
            className="flex items-center justify-between gap-3 border-b px-4 py-3 last:border-b-0"
          >
            <div className="min-w-0">
              <strong className="break-all font-medium">{row.kind}</strong>
              <p className="text-muted-foreground">
                <Time at={row.failedAt} /> · {plural(row.attempts, "attempt")}
              </p>
            </div>
            <Button
              onClick={() =>
                act(async () => {
                  await read(api.deliveries[":id"].retry.$post({ param: { id: row.id } }));
                  await refetch();
                }, "Delivery queued")
              }
            >
              Retry
            </Button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
