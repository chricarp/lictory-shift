import {
  nodeReaches,
  nodeReachOf,
  type NodeState,
  type OrganizationRole,
} from "@lictory/shift-contracts";
import type { Bar } from "@lictory/shift-contracts/band";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Ban,
  CirclePause,
  CirclePlay,
  Copy,
  Ellipsis,
  LoaderCircle,
  Pencil,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { plural, visibleText } from "../lib/format.ts";
import { nodeStateLabel } from "../lib/labels.ts";
import { useMe } from "../lib/session.ts";
import { Chip, Tooltip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { act, copy } from "../ui/toast.tsx";
import { waitsNow } from "../work/band.tsx";
import { EditNode } from "./dialogs.tsx";
import { refreshFleet, type Node, type Pool } from "./fleet.tsx";
import { restartCommand, troubles, type Trouble } from "./trouble.ts";
import { repairCommand, versionState } from "./versions.ts";

const mayAdmit = (node: Node, role: OrganizationRole | undefined) =>
  nodeReaches.indexOf(role ? nodeReachOf(role) : "none") > nodeReaches.indexOf(node.reach);
const useSteps = (node: Node) => {
  const { me, can } = useMe();
  const role = me?.organization.role as OrganizationRole | undefined;
  const everything = role !== undefined && nodeReachOf(role) === "private";
  const manage = can("manageFleet");
  return {
    manage,
    everything,
    has: (step: Node["steps"][number]) => manage && node.steps.includes(step),
    take: (step: "drain" | "resume", done: string) =>
      act(async () => {
        await read(api.nodes[":id"].steps.$post({ param: { id: node.id }, json: { step } }));
        await refreshFleet();
      }, done),
    admits: manage && mayAdmit(node, role),
    admit: () =>
      act(
        async () => {
          await read(api.nodes[":id"].admit.$post({ param: { id: node.id } }));
          await refreshFleet();
        },
        everything
          ? `${node.name} may run every project`
          : `${node.name} may run every project that is not private`,
      ),
    resume: () =>
      act(async () => {
        await read(
          api.nodes[":id"].steps.$post({ param: { id: node.id }, json: { step: "resume" } }),
        );
        await refreshFleet();
      }, `${node.name} can take jobs when online`),
    update: () =>
      copy(
        repairCommand(location.origin),
        `Copied. Run it on ${node.machine.hostname} to update the machine.`,
      ),
  };
};

const stateTone = {
  active: "success",
  draining: "attention",
  quarantined: "danger",
  removed: "neutral",
} as const;
/** Whether it works, in a dot and the words that are not obvious. */
export const Dot = ({ node }: { node: Node }) => (
  <span
    className={cn(
      "size-2 shrink-0 rounded-[2px]",
      node.online && node.refusing ? "bg-warning" : node.online ? "bg-success" : "bg-input",
    )}
    aria-hidden
  />
);
export function MachineChips({ node, release }: { node: Node; release: string | null }) {
  const version = versionState(node, release);
  const state: NodeState = node.state;
  return (
    <>
      {!node.online ? (
        <Chip>Offline</Chip>
      ) : node.refusing ? (
        <Chip tone="attention">Refuses jobs</Chip>
      ) : (
        <span className="sr-only">Online</span>
      )}
      {state !== "active" && <Chip tone={stateTone[state]}>{nodeStateLabel[state]}</Chip>}
      {node.reach === "organization" && (
        <Tooltip label="Only an owner can allow them.">
          <button type="button" className="rounded-sm">
            <Chip>No private projects</Chip>
          </button>
        </Tooltip>
      )}
      {version === "updating" && (
        <Chip icon={<LoaderCircle className="animate-spin" aria-hidden />}>Updating</Chip>
      )}
      {version === "pending" && (
        <Tooltip label="Machines of a pool update one after another.">
          <button type="button" className="rounded-sm">
            <Chip>Update waiting</Chip>
          </button>
        </Tooltip>
      )}
    </>
  );
}

/** What is wrong, and the way out next to it. */
export function Troubles({
  node,
  release,
  className,
}: {
  node: Node;
  release: string | null;
  className?: string;
}) {
  const { manage, admits, admit, update } = useSteps(node);
  const all = troubles(node, release);
  if (!all.length) return null;
  const button: Record<
    NonNullable<Trouble["fix"]>,
    { label: string; run: () => unknown } | null
  > = {
    admit: admits ? { label: "Allow", run: admit } : null,
    restart: manage
      ? {
          label: "Copy restart command",
          run: () => copy(restartCommand, `Copied. Run it on ${node.machine.hostname}.`),
        }
      : null,
    update: manage ? { label: "Copy update command", run: update } : null,
  };
  return (
    <ul className={cn("space-y-1.5", className)}>
      {all.map((t) => {
        const fix = t.fix && button[t.fix];
        return (
          <li
            key={t.text}
            className={cn(
              "tone flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md px-3 py-1.5 text-xs",
              t.tone === "danger" ? "[--tone:var(--destructive)]" : "[--tone:var(--warning)]",
            )}
          >
            <span className="min-w-48 flex-1 wrap-anywhere">
              <span className="font-medium">{visibleText(t.text)}</span> {t.todo}
            </span>
            {fix && (
              <Button size="sm" onClick={fix.run}>
                {fix.label}
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** More empty places than this say nothing more. */
const EMPTY = 8;
/** One cell for each place, the job that has it inside. */
export function Slots({ node, bars }: { node: Node; bars: readonly Bar[] }) {
  const live = bars.filter((b) => !b.to);
  const hidden = Math.max(0, node.running - live.length);
  const free = Math.max(0, node.machine.slots - live.length - hidden);
  const cell = "grid h-6 min-w-6 place-items-center rounded-[4px] font-mono text-[11px] touch:h-9";
  return (
    <ul aria-label={`Slots of ${node.name}`} className="flex flex-wrap gap-1">
      {live.map((b) => (
        <li key={b.id}>
          <Link
            to="/jobs/$jobId"
            params={{ jobId: b.jobId }}
            title={visibleText(b.title)}
            aria-label={`${b.name} ${visibleText(b.title)}${waitsNow(b) ? ", waits for a person" : ""}`}
            className={cn(
              cell,
              "px-1.5 font-medium hover:brightness-95",
              waitsNow(b) ? "tone [--tone:var(--warning)]" : "tone [--tone:var(--ring)]",
            )}
          >
            {b.name}
          </Link>
        </li>
      ))}
      {hidden > 0 && (
        <li className={cn(cell, "bg-muted px-1.5 text-muted-foreground")}>
          {hidden}
          <span className="sr-only">
            {` ${hidden === 1 ? "job" : "jobs"} of projects you cannot see`}
          </span>
        </li>
      )}
      {Array.from({ length: Math.min(free, EMPTY) }, (_, i) => (
        <li key={i} aria-hidden className={cn(cell, "w-6 border border-dashed border-input/70")} />
      ))}
      {free > EMPTY && (
        <li aria-hidden className={cn(cell, "px-1 text-muted-foreground")}>
          +{free - EMPTY}
        </li>
      )}
      <li className="sr-only">{plural(free, "slot")} free</li>
    </ul>
  );
}

export function MachineMenu({
  node,
  pools,
  release,
}: {
  node: Node;
  pools: readonly Pool[];
  release: string | null;
}) {
  const [asking, setAsking] = useState<"quarantine" | "remove" | null>(null);
  const [editing, setEditing] = useState(false);
  const navigate = useNavigate();
  const { manage, everything, has, take, admits, admit, resume, update } = useSteps(node);
  const behind = versionState(node, release);
  if (!manage) return null;
  return (
    <>
      <Menu
        trigger={
          <IconButton label={`Actions for ${node.name}`} className="-mr-2">
            <Ellipsis aria-hidden />
          </IconButton>
        }
      >
        {admits && (
          <MenuItem icon={<ShieldCheck aria-hidden />} onSelect={admit}>
            {everything ? "Allow every project" : "Allow projects"}
          </MenuItem>
        )}
        {has("resume") && (
          <MenuItem icon={<CirclePlay aria-hidden />} onSelect={resume}>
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
          <MenuItem icon={<Copy aria-hidden />} onSelect={update}>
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
          if (asking === "remove") await navigate({ to: "/machines" });
          await refreshFleet();
        }}
      >
        {node.running > 0
          ? `Its ${plural(node.running, "job")} ${node.running === 1 ? "stops" : "stop"} now and ${node.running === 1 ? "continues" : "continue"} on another machine. `
          : ""}
        {asking === "remove"
          ? "It must join again to come back."
          : "It takes no work until you resume it."}
      </Confirm>
    </>
  );
}
