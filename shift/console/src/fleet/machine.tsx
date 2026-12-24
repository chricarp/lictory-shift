import type { Bar } from "@lictory/shift-contracts/band";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Server } from "lucide-react";
import { useState } from "react";
import { cn } from "../lib/cn.ts";
import { clock, duration, gigabytes, plural, visibleText } from "../lib/format.ts";
import { causeLabel, codingToolLabel } from "../lib/labels.ts";
import { queries } from "../lib/queries.ts";
import { BackLink, Column, Page } from "../shell/page.tsx";
import { Segmented, Time, useNow } from "../ui/bits.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { Fact } from "../ui/rows.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { BandKey, barWords, Lanes, waitsNow } from "../work/band.tsx";
import { useFleet, type Node, type Pool } from "./fleet.tsx";
import { MachineChips, MachineMenu, Troubles } from "./parts.tsx";

const route = getRouteApi("/machines/$nodeId");

export function MachinePage() {
  const { nodeId } = route.useParams();
  const { data, error, refetch } = useFleet();
  const node = data?.machines.find((n) => n.id === nodeId);
  return (
    <Page
      title={node?.name ?? "Machine"}
      back={<BackLink to="/machines" label="All machines" />}
      heading={
        node && (
          <span className="flex items-center gap-2">
            <span className="truncate">{node.name}</span>
            <MachineChips node={node} release={data!.release} />
          </span>
        )
      }
      actions={node && <MachineMenu node={node} pools={data!.pools} release={data!.release} />}
    >
      {!data ? (
        error ? (
          <Failed error={error} retry={refetch} />
        ) : (
          <RowsLoading label="Loading the machine" />
        )
      ) : node ? (
        <Machine node={node} pools={data.pools} release={data.release} />
      ) : (
        <Empty
          icon={<Server />}
          title="This machine is gone"
          action={
            <Link to="/machines" className={buttonClass()}>
              All machines
            </Link>
          }
        />
      )}
    </Page>
  );
}

const spans = { "24": "24 hours", "168": "7 days" } as const;
const FEW = 12;
function Machine({
  node,
  pools,
  release,
}: {
  node: Node;
  pools: readonly Pool[];
  release: string | null;
}) {
  const [hours, setHours] = useState<keyof typeof spans>("24");
  const [most, setMost] = useState(FEW);
  const band = useQuery(queries.band({ machineId: node.id, hours }));
  const { data: doing } = useQuery({ ...queries.doing({}), enabled: node.running > 0 });
  const now = useNow(true, 10_000);
  const { machine } = node;
  const bars = band.data?.bars ?? [];
  const live = bars.filter((b) => !b.to);
  const past = bars.filter((b) => b.to);
  const failed = past.filter((b) => b.outcome === "failed").length;
  const lost = past.filter((b) => b.outcome === "lost").length;
  const outages = band.data?.outages ?? [];
  const hidden = Math.max(0, node.running - live.length);
  return (
    <Column wide>
      <Troubles node={node} release={release} />
      <Panel title={`Slots: ${node.running} of ${machine.slots} in use`}>
        {hidden + live.length === 0 && (
          <p className="px-4 py-3 text-muted-foreground">No job runs here now.</p>
        )}
        {hidden > 0 && (
          <p className="px-4 py-3 text-muted-foreground">
            {plural(hidden, "job")} of projects you cannot see
          </p>
        )}
        {live.length > 0 && (
          <ul className={cn(hidden > 0 && "border-t")}>
            {live.map((b) => {
              const at = doing?.find((d) => d.jobId === b.jobId);
              return (
                <Run key={b.id} bar={b}>
                  <span className="min-w-0 truncate text-xs text-muted-foreground max-sm:hidden sm:flex-1">
                    {at && `${at.words} ${visibleText(at.what ?? "")}`}
                  </span>
                  <span
                    className={cn(
                      "text-xs whitespace-nowrap",
                      waitsNow(b) ? "text-warning" : "text-ring",
                    )}
                  >
                    {waitsNow(b) ? "Waits for a person" : "Running"}
                  </span>
                  <span className="w-14 text-right text-xs text-muted-foreground tabular-nums">
                    {duration(now - Date.parse(b.from))}
                  </span>
                </Run>
              );
            })}
          </ul>
        )}
      </Panel>
      <Panel
        title="Runs"
        action={
          <Segmented
            label="How far back"
            value={hours}
            onChange={setHours}
            options={(["24", "168"] as const).map((value) => ({ value, label: spans[value] }))}
          />
        }
      >
        {!band.data ? (
          band.error ? (
            <Failed error={band.error} retry={band.refetch} />
          ) : (
            <RowsLoading rows={3} label="Loading runs" />
          )
        ) : bars.length || outages.length ? (
          <>
            <div className="px-4 pt-3 pb-1">
              <Lanes
                data={band.data}
                lanes={[{ id: node.id, name: node.name, bars }]}
                label={`Runs on ${node.name}`}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 border-b px-4 pb-3">
              <p className="text-muted-foreground">
                {plural(bars.length, "run")}
                {band.data.more && " and older ones"}
                {failed > 0 && ` · ${failed} failed`}
                {lost > 0 && ` · ${lost} lost`}
              </p>
              <BandKey outages={outages.length > 0} />
            </div>
            {outages.length > 0 && (
              <ul aria-label="Times offline" className="border-b px-4 py-2.5">
                {outages.map((o) => (
                  <li key={o.from} className="flex justify-between gap-3">
                    <span>Offline from {clock(o.from)}</span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {o.to ? "" : "still, "}
                      {duration((o.to ? Date.parse(o.to) : now) - Date.parse(o.from))}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <ul>
              {past.slice(0, most).map((b) => (
                <Run key={b.id} bar={b}>
                  <span
                    className={cn(
                      "ml-auto text-right text-xs whitespace-nowrap",
                      b.outcome === "failed" || b.outcome === "lost"
                        ? "text-destructive"
                        : "text-muted-foreground",
                      b.outcome === "merged" && "text-merged",
                    )}
                  >
                    {barWords[b.outcome]}
                    {b.cause && `: ${causeLabel(b.cause)}`}
                  </span>
                  <span className="w-14 text-right text-xs text-muted-foreground tabular-nums max-sm:hidden">
                    {duration(Date.parse(b.to!) - Date.parse(b.from))}
                  </span>
                  <Time at={b.to!} className="w-9 text-right text-xs" />
                </Run>
              ))}
            </ul>
            {past.length > most && (
              <div className="flex justify-center border-t py-2.5">
                <Button size="sm" onClick={() => setMost(most + 50)}>
                  Show more
                </Button>
              </div>
            )}
          </>
        ) : (
          <p className="px-4 py-6 text-center text-muted-foreground">
            Nothing ran here in the last {spans[hours]}.
          </p>
        )}
      </Panel>
      <Panel title="Machine">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3.5 px-4 py-3.5 md:grid-cols-4">
          <Fact label="Host">{machine.hostname}</Fact>
          <Fact label="System">
            {machine.os} {machine.arch}
          </Fact>
          <Fact label="Version">{machine.version}</Fact>
          <Fact label="Pool">{pools.find((p) => p.id === node.poolId)?.name}</Fact>
          <Fact label="Processors">{machine.cpus}</Fact>
          <Fact label="Memory">
            {node.online
              ? `${gigabytes(machine.freeMemoryMb)} of ${gigabytes(machine.memoryMb)} free`
              : gigabytes(machine.memoryMb)}
          </Fact>
          <Fact label="Disk">
            {node.online ? `${gigabytes(machine.freeDiskMb)} free` : "Unknown"}
          </Fact>
          <Fact label="Jobs run in">
            {machine.isolation === "container" ? "Their own container" : "A plain process"}
          </Fact>
          <Fact label="Last seen">
            <Time at={node.lastSeenAt} />
          </Fact>
          <Fact label="Joined">
            <Time at={node.createdAt} />
          </Fact>
        </dl>
        <div className="border-t px-4 py-3">
          <p className="text-xs text-muted-foreground">Coding agents</p>
          <ul>
            {node.agents
              .filter((a) => a.version)
              .map(({ id, version, state }) => (
                <li key={id}>
                  {codingToolLabel[id]} {version}
                  {state === "image" && (
                    <span className="text-muted-foreground"> from the image</span>
                  )}
                </li>
              ))}
          </ul>
          {!node.agents.some((a) => a.version) && <p>None</p>}
        </div>
      </Panel>
    </Column>
  );
}
const Run = ({ bar, children }: { bar: Bar; children: React.ReactNode }) => (
  <li className="border-b last:border-b-0">
    <Link
      to="/jobs/$jobId"
      params={{ jobId: bar.jobId }}
      className="focus-inset flex min-h-10 items-center gap-3 px-4 py-1.5 hover:bg-muted/60 touch:min-h-11"
    >
      <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">{bar.name}</span>
      <span className="min-w-0 truncate font-medium">{visibleText(bar.title)}</span>
      {children}
    </Link>
  </li>
);
