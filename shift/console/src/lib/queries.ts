import type { ChangeState, JobState, ProjectCapability } from "@lictory/shift-contracts";
import type { UsageGroup } from "@lictory/shift-contracts/usage";
import type { LiveEvent } from "@lictory/shift-contracts/api";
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
  limit?: number;
};
const jobQuery = ({ states, changes, mine, limit, projectId, search }: JobFilter) => ({
  ...(projectId && { projectId }),
  ...(search && { search }),
  ...(states && { states: states.join(",") }),
  ...(changes && { changes: changes.join(",") }),
  ...(mine && { mine: "true" }),
  ...(limit && { limit: String(limit) }),
});

export const queries = {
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
  profiles: (archived = false) =>
    queryOptions({
      queryKey: ["settings", "profiles", { archived }],
      queryFn: ({ signal }) =>
        read(
          api.profiles.$get({ query: archived ? { archived: "true" } : {} }, { init: { signal } }),
        ).then((r) => r.profiles),
    }),
  models: () =>
    queryOptions({
      queryKey: ["settings", "models"],
      queryFn: ({ signal }) =>
        read(api["model-connections"].$get({}, { init: { signal } })).then((r) => r.connections),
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
      queryFn: ({ signal }) =>
        read(api.tokens.$get({}, { init: { signal } })).then((r) => r.tokens),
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
  fleet: () =>
    queryOptions({
      queryKey: ["fleet"],
      queryFn: ({ signal }) => read(api.fleet.$get({}, { init: { signal } })),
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

const refetch = throttleByKey(
  1500,
  (key) => void client.invalidateQueries({ queryKey: JSON.parse(key) as QueryKey }),
);
/** Counted with every model call, and read over many days: a slower pace is enough. */
const refetchUsage = throttleByKey(
  15_000,
  () => void client.invalidateQueries({ queryKey: ["usage"] }),
);
const stale = (...key: QueryKey) => refetch(JSON.stringify(key));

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
export function applyLive({ topic, id }: LiveEvent): void {
  switch (topic) {
    case "job":
      watchers.get(id)?.forEach((run) => run());
      stale("job", id);
      stale("jobs");
      refetchUsage("usage");
      return;
    case "request":
      stale("requests");
      return;
    case "node":
      stale("fleet");
      // Why a job waits depends on the nodes.
      stale("jobs");
      return;
    case "project":
      stale("projects");
      stale("project", id);
      stale("requests");
      stale("job");
      stale("jobs");
      return;
    case "settings":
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
  void client.invalidateQueries();
}
export const refreshSettings = () => client.invalidateQueries({ queryKey: ["settings"] });
/** After a person's own act: what they see next must already include it. */
export const refreshJob = (id: string) => {
  watchers.get(id)?.forEach((run) => run());
  return Promise.all([
    client.invalidateQueries({ queryKey: ["job", id] }),
    client.invalidateQueries({ queryKey: ["requests"] }),
    client.invalidateQueries({ queryKey: ["jobs"] }),
  ]);
};
