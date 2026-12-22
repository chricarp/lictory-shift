import type { Band, Bar } from "@lictory/shift-contracts/band";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Ellipsis, OctagonX, Pencil, Play, Plus, Search, Server, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { api, read } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import { useWide } from "../lib/media.ts";
import { client, queries, useProjects, type Fleet } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { useNewOnArrival } from "../shell/arrival.ts";
import { Column, Page } from "../shell/page.tsx";
import { Chip, Tooltip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Panel, TextInput } from "../ui/form.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { act, toast } from "../ui/toast.tsx";
import { Axis, Lanes } from "../work/band.tsx";
import { AddNode, EditPool } from "./dialogs.tsx";
import { Dot, MachineChips, MachineMenu, Slots, Troubles } from "./parts.tsx";
import { troubles } from "./trouble.ts";
import { versionState } from "./versions.ts";

export type Node = Fleet["nodes"][number];
export type Pool = Fleet["pools"][number];
export const refreshFleet = () => client.invalidateQueries({ queryKey: ["fleet"] });

export const useFleet = () =>
  useQuery({ ...queries.fleet(), refetchInterval: 15_000, refetchOnWindowFocus: "always" });

/** Above this many a person looks for a machine by its name. */
const MANY = 12;
export function FleetPage() {
  const { can } = useMe();
  const manage = can("manageFleet");
  const { data, error, refetch } = useFleet();
  const { data: band } = useQuery(queries.band({}));
  const [adding, setAdding] = useState<string | null>(null);
  const [pool, setPool] = useState<Pool | "new" | null>(null);
  const [stopping, setStopping] = useState(false);
  const [term, setTerm] = useState("");
  const defaultPool = data?.pools.find((p) => p.isDefault);
  useNewOnArrival(() => setAdding(defaultPool!.id), manage && defaultPool !== undefined);
  const bars = useMemo(() => Map.groupBy(band?.bars ?? [], (b) => b.machineId), [band]);
  const online = data?.nodes.filter((n) => n.online) ?? [];
  const working = online.filter((n) => n.state === "active" && !n.refusing);
  const slots = working.reduce((sum, n) => sum + n.machine.slots, 0);
  const running = working.reduce((sum, n) => sum + n.running, 0);
  const behind = data?.nodes.filter((n) => versionState(n, data.release)).length ?? 0;
  const wanted = term.trim().toLowerCase();
  const found = (data?.nodes ?? []).filter(
    (n) => !wanted || `${n.name} ${n.machine.hostname}`.toLowerCase().includes(wanted),
  );
  return (
    <Page
      title="Machines"
      actions={
        <>
          {(manage || can("manageOrganization")) && (
            <Menu
              trigger={
                <IconButton label="More actions">
                  <Ellipsis aria-hidden />
                </IconButton>
              }
            >
              {manage && (
                <MenuItem icon={<Plus aria-hidden />} onSelect={() => setPool("new")}>
                  New pool
                </MenuItem>
              )}
              {can("manageOrganization") && (
                <>
                  <MenuLine />
                  <MenuItem
                    danger
                    icon={<OctagonX aria-hidden />}
                    onSelect={() => setStopping(true)}
                  >
                    Stop everything
                  </MenuItem>
                </>
              )}
            </Menu>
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
          <RowsLoading label="Loading machines" />
        )
      ) : (
        <Column wide>
          <Stopped />
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 empty:hidden">
            {data.nodes.length > 0 && (
              <p className="flex-1 text-muted-foreground">
                <strong className="font-medium text-foreground">
                  {online.length} of {plural(data.nodes.length, "machine")} online
                </strong>
                {slots > 0 && ` · ${running} of ${plural(slots, "slot")} in use`}
                {behind > 0 && ` · ${behind} not on version ${data.release}`}
              </p>
            )}
            {data.nodes.length > MANY && (
              <div className="relative w-full sm:w-60">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <TextInput
                  type="search"
                  aria-label="Find a machine"
                  placeholder="Find a machine"
                  className="h-8 pl-8 touch:h-10"
                  value={term}
                  onChange={(e) => setTerm(e.target.value)}
                />
              </div>
            )}
          </div>
          {data.pools.map((p) => {
            const nodes = found.filter((n) => n.poolId === p.id);
            if (wanted && !nodes.length) return null;
            return (
              <PoolPanel
                key={p.id}
                pool={p}
                nodes={nodes}
                pools={data.pools}
                release={data.release}
                band={band}
                bars={bars}
                manage={manage}
                onAdd={() => setAdding(p.id)}
                onEdit={() => setPool(p)}
              />
            );
          })}
          {wanted && !found.length && (
            <p className="py-8 text-center text-muted-foreground">No machine has this name.</p>
          )}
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
          toast(`Stopped ${plural(jobs, "job")} and paused ${plural(projects, "project")}`);
        }}
      >
        Every running job stops and keeps its work. Nothing new starts until you resume everything
        here.
      </Confirm>
    </Page>
  );
}

/** After an emergency stop: what waits, and the one way back. */
function Stopped() {
  const { can } = useMe();
  const { data } = useQuery({ ...queries.stop(), refetchInterval: 30_000 });
  if (!data) return null;
  return (
    <div
      role="status"
      className="tone flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl px-4 py-3 [--tone:var(--warning)]"
    >
      <p className="min-w-48 flex-1">
        <strong className="font-semibold">Everything is stopped.</strong>{" "}
        {plural(data.projects, "project")} paused, {plural(data.jobs, "job")} on hold.
      </p>
      {can("manageOrganization") && (
        <Button
          variant="solid"
          onClick={() =>
            act(async () => {
              await read(api.stop.$delete());
              await client.invalidateQueries();
            }, "Everything goes on")
          }
        >
          <Play aria-hidden />
          Resume everything
        </Button>
      )}
    </div>
  );
}

const PAGE = 25;
const columns =
  "lg:grid-cols-[11rem_minmax(0,1fr)_16rem_1.75rem] xl:grid-cols-[13rem_minmax(0,1fr)_20rem_1.75rem]";
function PoolPanel({
  pool,
  nodes,
  pools,
  release,
  band,
  bars,
  manage,
  onAdd,
  onEdit,
}: {
  pool: Pool;
  nodes: readonly Node[];
  pools: readonly Pool[];
  release: string | null;
  band: Band | undefined;
  bars: ReadonlyMap<string, readonly Bar[]>;
  manage: boolean;
  onAdd: () => void;
  onEdit: () => void;
}) {
  const projects = useProjects();
  const wide = useWide();
  const [removing, setRemoving] = useState(false);
  const [most, setMost] = useState(PAGE);
  const names = pool.projectIds?.map((id) => projects.byId(id)?.name ?? "a project you cannot see");
  // What needs a person stands above what works.
  const sorted = nodes.toSorted(
    (a, b) =>
      Number(troubles(b, release).length > 0) - Number(troubles(a, release).length > 0) ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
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
        <>
          {wide && band && (
            <div aria-hidden className={`grid gap-x-4 px-4 pt-2 text-xs ${columns}`}>
              <span className="text-muted-foreground">Last 24 hours</span>
              <Axis from={Date.parse(band.from)} to={Date.parse(band.to)} />
              <span className="text-muted-foreground">Slots</span>
            </div>
          )}
          <ul>
            {sorted.slice(0, most).map((n) => (
              <li key={n.id} className="border-b px-4 py-2.5 last:border-b-0">
                <div
                  className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 ${columns}`}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <Dot node={n} />
                    <Link
                      to="/machines/$nodeId"
                      params={{ nodeId: n.id }}
                      className="min-w-0 rounded-sm font-medium wrap-anywhere hover:underline"
                    >
                      {n.name}
                    </Link>
                    <MachineChips node={n} release={release} />
                  </div>
                  {wide && (
                    <div className="min-w-0">
                      {band && (
                        <Lanes
                          data={band}
                          lanes={[{ id: n.id, name: n.name, bars: bars.get(n.id) ?? [] }]}
                          axis={false}
                          label={`Runs on ${n.name}`}
                        />
                      )}
                    </div>
                  )}
                  <div className="max-lg:order-1 max-lg:col-span-2">
                    <Slots node={n} bars={bars.get(n.id) ?? []} />
                  </div>
                  <div className="flex justify-end">
                    <MachineMenu node={n} pools={pools} release={release} />
                  </div>
                </div>
                <Troubles node={n} release={release} className="mt-2" />
              </li>
            ))}
          </ul>
          {sorted.length > most && (
            <div className="flex justify-center border-t py-2.5">
              <Button size="sm" onClick={() => setMost(most + PAGE)}>
                Show {Math.min(PAGE, sorted.length - most)} of {sorted.length - most} more
              </Button>
            </div>
          )}
        </>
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
