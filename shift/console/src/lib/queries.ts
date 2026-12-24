import type {
  ChangeState,
  JobState,
  OrganizationSettings,
  ProjectCapability,
} from "@lictory/shift-contracts";
import type { UsageGroup } from "@lictory/shift-contracts/usage";
import type { JobDetail, LiveEvent } from "@lictory/shift-contracts/api";
import {
  infiniteQueryOptions,
  QueryClient,
  queryOptions,
  useQuery,
  type QueryKey,
} from "@tanstack/react-query";
import { api, Failure, read } from "./api.ts";
import { throttleByKey } from "./throttle.ts";

export const client = new QueryClient({
  defaultOptions: {
    queries: {
      // The live stream says what changed; the clock never does.
      staleTime: Infinity,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      retry: (failures, error) =>
        failures < 2 &&
        !(error instanceof Failure && !["offline", "unavailable"].includes(error.kind)),
    },
  },
});

export type JobFilter = {
  projectId?: string;
  states?: readonly JobState[];
  changes?: readonly ChangeState[];
  search?: string;
  mine?: boolean;
  requestedBy?: string;
  limit?: number;
};
const jobQuery = ({ states, changes, mine, requestedBy, limit, projectId, search }: JobFilter) => ({
  ...(projectId && { projectId }),
  ...(search && { search }),
  ...(states && { states: states.join(",") }),
  ...(changes && { changes: changes.join(",") }),
  ...(mine && { mine: "true" }),
  ...(requestedBy && { requestedBy }),
  ...(limit && { limit: String(limit) }),
});

export const queries = {
  notifications: () =>
    queryOptions({
      queryKey: ["settings", "notifications"],
      queryFn: () => read(api.notifications.$get()),
    }),
  projects: (archived = false) =>
    queryOptions({
      queryKey: ["projects", { archived }],
      queryFn: ({ signal }) =>
        read(
          api.projects.$get({ query: archived ? { archived: "true" } : {} }, { init: { signal } }),
        ).then((r) => r.projects),
    }),
  project: (id: string) =>
    queryOptions({
      queryKey: ["project", id],
      queryFn: ({ signal }) =>
        read(api.projects[":id"].$get({ param: { id } }, { init: { signal } })),
    }),
  jobs: (filter: JobFilter) =>
    queryOptions({
      queryKey: ["jobs", filter],
      queryFn: ({ signal }) =>
        read(api.jobs.$get({ query: jobQuery(filter) }, { init: { signal } })),
      placeholderData: (before) => before,
    }),
  jobPages: (filter: JobFilter) =>
    infiniteQueryOptions({
      queryKey: ["jobs", "pages", filter],
      queryFn: ({ signal, pageParam }) =>
        read(
          api.jobs.$get(
            { query: { ...jobQuery(filter), ...(pageParam && { before: pageParam }) } },
            { init: { signal } },
          ),
        ),
      initialPageParam: "",
      getNextPageParam: (page) => page.next,
      placeholderData: (before) => before,
    }),
  job: (id: string) =>
    queryOptions({
      queryKey: ["job", id],
      queryFn: ({ signal }) => read(api.jobs[":id"].$get({ param: { id } }, { init: { signal } })),
    }),
  diff: (id: string) =>
    queryOptions({
      queryKey: ["diff", id],
      queryFn: ({ signal }) =>
        read(api.jobs[":id"].diff.$get({ param: { id } }, { init: { signal } })),
    }),
  requests: (jobId?: string) =>
    queryOptions({
      queryKey: ["requests", jobId ?? "all"],
      queryFn: ({ signal }) =>
        read(
          api.requests.$get(
            { query: { open: "true", ...(jobId && { jobId }) } },
            { init: { signal } },
          ),
        ).then((r) => r.requests),
    }),
  agents: (archived = false, projectId?: string, scheduled = false) =>
    queryOptions({
      queryKey: ["settings", "agents", { archived, projectId, scheduled }],
      queryFn: ({ signal }) =>
        read(
          api.agents.$get(
            { query: { archived: String(archived), projectId, scheduled: String(scheduled) } },
            { init: { signal } },
          ),
        ).then((r) => r.agents),
    }),
  models: () =>
    queryOptions({
      queryKey: ["settings", "models"],
      queryFn: ({ signal }) =>
        read(api["model-connections"].$get({}, { init: { signal } })).then((r) => r.connections),
    }),
  /** The subscriptions this person may see, and the machines that are signed in to them. */
  plans: () =>
    queryOptions({
      queryKey: ["settings", "plans"],
      queryFn: ({ signal }) =>
        read(api["sign-ins"].$get({}, { init: { signal } })).then((r) => r.plans),
    }),
  budgets: () =>
    queryOptions({
      queryKey: ["usage", "budgets"],
      queryFn: ({ signal }) =>
        read(api.budgets.$get({}, { init: { signal } })).then((r) => r.budgets),
    }),
  usage: (query: {
    group: UsageGroup;
    from: string;
    to: string;
    projectId?: string;
    mine?: "true";
  }) =>
    queryOptions({
      queryKey: ["usage", "report", query],
      queryFn: ({ signal }) => read(api.usage.$get({ query }, { init: { signal } })),
      placeholderData: (before) => before,
    }),
  triggers: (projectId: string) =>
    queryOptions({
      queryKey: ["project", projectId, "triggers"],
      queryFn: ({ signal }) =>
        read(
          api.projects[":id"].triggers.$get({ param: { id: projectId } }, { init: { signal } }),
        ).then((r) => r.triggers),
    }),
  environment: (projectId: string) =>
    queryOptions({
      queryKey: ["project", projectId, "environment"],
      queryFn: ({ signal }) =>
        read(
          api.projects[":id"].environment.$get({ param: { id: projectId } }, { init: { signal } }),
        ),
    }),
  outcomes: (query: { from: string; to: string; projectId?: string; mine?: "true" }) =>
    queryOptions({
      queryKey: ["usage", "outcomes", query],
      queryFn: ({ signal }) => read(api.usage.outcomes.$get({ query }, { init: { signal } })),
      placeholderData: (before) => before,
    }),
  connections: () =>
    queryOptions({
      queryKey: ["settings", "connections"],
      queryFn: ({ signal }) =>
        read(api.connections.$get({}, { init: { signal } })).then((r) => r.connections),
    }),
  repositories: (id: string) =>
    queryOptions({
      queryKey: ["settings", "repositories", id],
      queryFn: ({ signal }) =>
        read(
          api.connections[":id"].repositories.$get({ param: { id } }, { init: { signal } }),
        ).then((r) => r.repositories),
    }),
  schedules: (projectId: string) =>
    queryOptions({
      queryKey: ["project", projectId, "schedules"],
      queryFn: ({ signal }) =>
        read(api.schedules.$get({ query: { projectId } }, { init: { signal } })).then(
          (r) => r.schedules,
        ),
    }),
  lictory: () =>
    queryOptions({
      queryKey: ["settings", "lictory"],
      queryFn: ({ signal }) =>
        read(api.lictory.connections.$get({}, { init: { signal } })).then((r) => r.connections),
      // Whether a server is reached is known by its silence, which sends no event.
      refetchInterval: 20_000,
    }),
  members: () =>
    queryOptions({
      queryKey: ["settings", "members"],
      queryFn: ({ signal }) =>
        read(api.members.$get({}, { init: { signal } })).then((r) => r.members),
    }),
  invitations: () =>
    queryOptions({
      queryKey: ["settings", "invitations"],
      queryFn: ({ signal }) =>
        read(api.invitations.$get({}, { init: { signal } })).then((r) => r.invitations),
    }),
  tokens: () =>
    queryOptions({
      queryKey: ["settings", "tokens"],
      queryFn: ({ signal }) => read(api.tokens.$get({}, { init: { signal } })),
    }),
  organizationSettings: () =>
    queryOptions({
      queryKey: ["settings", "organization"],
      queryFn: ({ signal }) => read(api.organization.settings.$get({}, { init: { signal } })),
    }),
  formerMembers: () =>
    queryOptions({
      queryKey: ["settings", "former-members"],
      queryFn: ({ signal }) =>
        read(api["former-members"].$get({}, { init: { signal } })).then((r) => r.members),
    }),
  sso: () =>
    queryOptions({
      queryKey: ["settings", "sso"],
      queryFn: ({ signal }) => read(api.sso.$get({}, { init: { signal } })),
    }),
  candidates: (projectId: string) =>
    queryOptions({
      queryKey: ["project", projectId, "candidates"],
      queryFn: ({ signal }) =>
        read(
          api.projects[":id"].candidates.$get({ param: { id: projectId } }, { init: { signal } }),
        ).then((r) => r.people),
    }),
  band: (
    query: { projectId?: string; mine?: "true"; machineId?: string; hours?: "24" | "168" } = {},
  ) =>
    queryOptions({
      queryKey: ["band", query],
      queryFn: ({ signal }) => read(api.band.$get({ query }, { init: { signal } })),
      placeholderData: (before) => before,
    }),
  doing: (query: { projectId?: string; mine?: "true" } = {}) =>
    queryOptions({
      queryKey: ["doing", query],
      queryFn: ({ signal }) =>
        read(api.doing.$get({ query }, { init: { signal } })).then((r) => r.jobs),
      placeholderData: (before) => before,
      // What an agent does changes all the time and wakes no list, so it is asked for while seen.
      refetchInterval: 5000,
    }),
  summary: (query: { since: string; projectId?: string; mine?: "true" }) =>
    queryOptions({
      queryKey: ["summary", query],
      queryFn: ({ signal }) => read(api.summary.$get({ query }, { init: { signal } })),
      placeholderData: (before) => before,
    }),
  stop: () =>
    queryOptions({
      queryKey: ["fleet", "stop"],
      queryFn: ({ signal }) => read(api.stop.$get({}, { init: { signal } })).then((r) => r.stopped),
    }),
  fleet: () =>
    queryOptions({
      queryKey: ["fleet"],
      queryFn: ({ signal }) => read(api.machines.$get({}, { init: { signal } })),
    }),
};
export type Project = NonNullable<
  Awaited<ReturnType<NonNullable<ReturnType<typeof queries.projects>["queryFn"]>>>
>[number];
export type Fleet = Awaited<ReturnType<NonNullable<ReturnType<typeof queries.fleet>["queryFn"]>>>;

/** Projects by id, for names and rights next to a job. */
export function useProjects() {
  const { data } = useQuery(queries.projects());
  return {
    list: data ?? [],
    startable:
      data?.filter((p) => p.managedBy === "shift" && p.capabilities.includes("startJob")) ?? [],
    ready: data !== undefined,
    byId: (id: string) => data?.find((p) => p.id === id),
    may: (id: string, capability: ProjectCapability) =>
      data?.find((p) => p.id === id)?.capabilities.includes(capability) ?? false,
  };
}

// ---------------------------------------------------------------- live updates

// An in-flight read may predate the notice. Let it finish and coalesce all
// notices during that read into one follow-up, including on the first load.
const pending = new WeakMap<Promise<unknown>, Promise<void>>();
async function invalidate(queryKey?: QueryKey) {
  const trailing: Promise<void>[] = [];
  for (const query of client.getQueryCache().findAll({ queryKey })) {
    const current = query.promise;
    if (!current || query.state.fetchStatus !== "fetching" || !query.isActive()) continue;
    if (!pending.has(current)) {
      const follow = () =>
        client.invalidateQueries(
          { queryKey: query.queryKey, exact: true },
          { cancelRefetch: false },
        );
      pending.set(current, current.then(follow, follow));
    }
    trailing.push(pending.get(current)!);
  }
  await Promise.all([
    client.invalidateQueries({ queryKey }, { cancelRefetch: false }),
    ...trailing,
  ]);
}
const refetch = throttleByKey(1500, (key) => {
  if (!document.hidden) void invalidate(JSON.parse(key) as QueryKey);
});
const refetchUsage = throttleByKey(15_000, () => {
  if (!document.hidden) void invalidate(["usage"]);
});
/** The picture of a day may lag a little. */
const refetchBand = throttleByKey(10_000, () => {
  if (!document.hidden) void invalidate(["band"]);
});
const stale = (...key: QueryKey) => refetch(JSON.stringify(key));

function changedLists(event: LiveEvent) {
  for (const query of client.getQueryCache().findAll({ queryKey: ["jobs"] })) {
    const filter = query.queryKey.at(-1) as JobFilter;
    if (event.projectId && filter.projectId && filter.projectId !== event.projectId) continue;
    if (event.states && filter.states && !event.states.some((s) => filter.states!.includes(s)))
      continue;
    if (event.topic === "node" || event.topic === "usage") {
      type Page = { jobs: { id: string; state: string }[] };
      const data = query.state.data as Page | { pages: Page[] } | undefined;
      if (!data) continue;
      const pages = "pages" in data ? data.pages : [data];
      if (!pages.some((page) => page.jobs.some((j) => j.state === "queued" || j.id === event.id)))
        continue;
    }
    stale(...query.queryKey);
  }
}

/** A job opened by its name, `PAY-30`. Everything here goes by its ID: true when the address has to. */
export function openedByName(address: string, job: JobDetail): boolean {
  if (address === job.id) return false;
  client.setQueryData(queries.job(job.id).queryKey, job);
  return true;
}

const watchers = new Map<string, Set<() => void>>();
/** Calls back whenever this job's log or state may have changed. */
export function watchJob(id: string, run: () => void): () => void {
  const set = watchers.get(id) ?? new Set();
  watchers.set(id, set.add(run));
  return () => {
    set.delete(run);
    if (!set.size) watchers.delete(id);
  };
}

/** A running job writes several times a second, so lists follow at a calmer pace than its own page. */
export function applyLive(event: LiveEvent): void {
  if (document.hidden) return;
  const { topic, id, states } = event;
  switch (topic) {
    case "log":
      watchers.get(id)?.forEach((run) => run());
      return;
    case "usage":
      refetchUsage("usage");
      stale("job", id);
      stale("settings", "agents");
      changedLists(event);
      return;
    case "job":
      watchers.get(id)?.forEach((run) => run());
      stale("job", id);
      stale("diff", id);
      changedLists(event);
      if (!states || states.some((s) => ["failed", "waiting", "completed", "canceled"].includes(s)))
        stale("attention");
      stale("settings", "agents");
      stale("fleet");
      stale("doing");
      refetchBand("band");
      return;
    case "request":
      refetchBand("band");
      stale("attention");
      stale("requests");
      return;
    case "node":
      stale("attention");
      stale("fleet");
      stale("settings", "agents");
      changedLists(event);
      return;
    case "project":
      stale("attention");
      stale("settings", "agents");
      stale("projects");
      stale("project", id);
      stale("fleet", "stop");
      stale("requests");
      stale("job");
      stale("jobs");
      return;
    case "settings":
      stale("attention");
      stale("me");
      stale("requests");
      stale("jobs");
      stale("project");
      stale("projects");
      stale("job");
      stale("settings");
      stale("usage");
  }
}
/** After the stream was down anything may have changed. */
export function refetchAll(): void {
  watchers.forEach((set) => set.forEach((run) => run()));
  void invalidate();
}
export const refreshSettings = () => invalidate(["settings"]);
/** Changes what is named and leaves the rest as it is. */
export async function saveOrganizationSettings(json: Partial<OrganizationSettings>): Promise<void> {
  await read(api.organization.settings.$patch({ json }));
  await Promise.all([refreshSettings(), invalidate(["project"])]);
}
/** After a person's own act: what they see next must already include it, unless the hub is gone. */
export const refreshJob = (id: string) => {
  watchers.get(id)?.forEach((run) => run());
  return Promise.race([
    Promise.all([
      invalidate(["job", id]),
      invalidate(["diff", id]),
      invalidate(["requests"]),
      invalidate(["attention"]),
      invalidate(["jobs"]),
      invalidate(["band"]),
    ]),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
};
