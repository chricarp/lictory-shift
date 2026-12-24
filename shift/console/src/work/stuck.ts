import type { OrganizationCapability } from "@lictory/shift-contracts";
import type { Attention, JobView } from "@lictory/shift-contracts/api";
import type { Wait } from "@lictory/shift-contracts/causes";

// Jobs that do not run, by what holds them. One outage that holds forty jobs is one thing to know.

/** They run as soon as there is room, without anybody. */
const line = new Set<Wait["on"]>(["slot", "project_limit"]);
export type Held = { on: Wait["on"]; wait: Wait; jobs: JobView[] };

export function byCause(jobs: readonly JobView[]): { queued: JobView[]; stuck: Held[] } {
  const queued: JobView[] = [];
  const stuck = new Map<string, Held>();
  for (const job of jobs) {
    const { wait } = job;
    if (!wait || line.has(wait.on)) {
      queued.push(job);
      continue;
    }
    const where =
      wait.on === "paused" || (wait.on === "host" && !wait.connectionId)
        ? job.projectId
        : (wait.connectionId ?? "");
    const key = `${wait.on} ${where} ${wait.on === "person" ? "" : wait.text}`;
    const group = stuck.get(key);
    if (group) group.jobs.push(job);
    else stuck.set(key, { on: wait.on, wait, jobs: [job] });
  }
  return { queued, stuck: [...stuck.values()].toSorted((a, b) => b.jobs.length - a.jobs.length) };
}

/** Where a person who may goes to end the wait. */
export const remedy: Partial<
  Record<Wait["on"], { to: string; label: string; needs: OrganizationCapability }>
> = {
  provider: { to: "/settings/agents", label: "Models", needs: "manageConnections" },
  rate_limit: { to: "/settings/agents", label: "Models", needs: "manageConnections" },
  budget: { to: "/settings/usage", label: "Budgets", needs: "manageBudgets" },
  host: { to: "/settings/code-hosts", label: "Code hosts", needs: "manageConnections" },
  machine: { to: "/machines", label: "Machines", needs: "manageFleet" },
  node: { to: "/machines", label: "Machines", needs: "readFleet" },
  setup: { to: "/settings/agents", label: "Agents", needs: "manageAgents" },
};

type Outage = NonNullable<Attention["outages"]>[number];
/** The page an outage is ended on. */
export function placeOf({ kind, id }: Pick<Outage, "kind" | "id">): {
  to: string;
  search?: { plan: string; machine: string };
} {
  if (kind === "sign-in") {
    const [plan, machine] = id.split(":") as [string, string];
    return { to: "/machines/agents", search: { plan, machine } };
  }
  const to = {
    hub: "/",
    model: "/settings/agents",
    host: "/settings/code-hosts",
    repository: `/projects/${id}`,
    branch: `/projects/${id}/schedules`,
    machine: `/machines/${id}`,
    "agent-version": "/machines/agents",
    channel: "/settings/channels",
    "own-channel": "/settings/notifications",
    audit: "/settings/audit",
    deliveries: "/settings/deliveries",
  }[kind];
  return { to };
}
