import { createRootRoute, createRoute, createRouter, redirect } from "@tanstack/react-router";
import { lazy } from "./lib/code.ts";
import { client, queries } from "./lib/queries.ts";
import { Root } from "./shell/root.tsx";
import type { SignInSearch } from "./fleet/sign-ins.tsx";
import { NotFound, PageFailed, PageLoading } from "./shell/page.tsx";
import { Work } from "./work/work.tsx";

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
export type WorkSearch = {
  q?: string | undefined;
  project?: string | undefined;
  mine?: true | undefined;
};

export const jobTabs = ["review", "activity"] as const;
export type JobTab = (typeof jobTabs)[number];

const root = createRootRoute({ component: Root, notFoundComponent: NotFound });
const work = createRoute({
  getParentRoute: () => root,
  path: "/",
  component: Work,
  validateSearch: (search: Record<string, unknown>): WorkSearch => {
    const q = text(search.q);
    const project = text(search.project);
    return { ...(q && { q }), ...(project && { project }), ...(search.mine ? { mine: true } : {}) };
  },
});
const job = createRoute({
  getParentRoute: () => root,
  path: "/jobs/$jobId",
  component: lazy(() => import("./job/job.tsx"), "JobPage"),
  validateSearch: (search: Record<string, unknown>): { view?: JobTab | undefined } => {
    const view = jobTabs.find((tab) => tab === search.view);
    return view ? { view } : {};
  },
  loader: ({ params }) => void client.prefetchQuery(queries.job(params.jobId)),
});
const projects = createRoute({
  getParentRoute: () => root,
  path: "/projects",
  component: lazy(() => import("./projects/projects.tsx"), "ProjectsPage"),
});
const project = createRoute({
  getParentRoute: () => root,
  path: "/projects/$projectId",
  component: lazy(() => import("./projects/project.tsx"), "ProjectPage"),
  loader: ({ params }) => void client.prefetchQuery(queries.project(params.projectId)),
});
const projectIndex = createRoute({
  getParentRoute: () => project,
  path: "/",
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/projects/$projectId/rules", params, replace: true });
  },
});
const projectRules = createRoute({
  getParentRoute: () => project,
  path: "/rules",
  component: lazy(() => import("./projects/rules.tsx"), "ProjectRules"),
});
const projectEnvironment = createRoute({
  getParentRoute: () => project,
  path: "/environment",
  component: lazy(() => import("./projects/environment.tsx"), "ProjectEnvironment"),
});
const projectSchedules = createRoute({
  getParentRoute: () => project,
  path: "/schedules",
  component: lazy(() => import("./projects/schedules.tsx"), "ProjectSchedules"),
});
const projectAccess = createRoute({
  getParentRoute: () => project,
  path: "/access",
  component: lazy(() => import("./projects/access.tsx"), "ProjectAccess"),
});
const fleet = createRoute({
  getParentRoute: () => root,
  path: "/machines",
  component: lazy(() => import("./fleet/fleet.tsx"), "FleetPage"),
});
const agents = createRoute({
  getParentRoute: () => root,
  path: "/machines/agents",
  component: lazy(() => import("./fleet/agents.tsx"), "AgentsPage"),
  validateSearch: (search: Record<string, unknown>): SignInSearch => {
    const [plan, machine] = [text(search.plan), text(search.machine)];
    return { ...(plan && { plan }), ...(machine && { machine }) };
  },
});
const machine = createRoute({
  getParentRoute: () => root,
  path: "/machines/$nodeId",
  component: lazy(() => import("./fleet/machine.tsx"), "MachinePage"),
});
/** Shown by the root in place of the app. */
const links = ["/setup", "/invite", "/reset-password"].map((path) =>
  createRoute({ getParentRoute: () => root, path }),
);
const settings = createRoute({
  getParentRoute: () => root,
  path: "/settings",
  component: lazy(() => import("./settings/settings.tsx"), "SettingsPage"),
});
const settingsIndex = createRoute({
  getParentRoute: () => settings,
  path: "/",
  component: lazy(() => import("./settings/settings.tsx"), "SettingsSection"),
});
const settingsSection = createRoute({
  getParentRoute: () => settings,
  path: "/$section",
  component: lazy(() => import("./settings/settings.tsx"), "SettingsSection"),
});

export const router = createRouter({
  routeTree: root.addChildren([
    work,
    job,
    projects,
    project.addChildren([
      projectIndex,
      projectRules,
      projectSchedules,
      projectEnvironment,
      projectAccess,
    ]),
    fleet,
    agents,
    machine,
    ...links,
    settings.addChildren([settingsIndex, settingsSection]),
  ]),
  defaultPreload: "intent",
  defaultPreloadStaleTime: 0,
  defaultPendingComponent: PageLoading,
  defaultPendingMs: 150,
  defaultErrorComponent: ({ error, reset }) => <PageFailed error={error} retry={reset} />,
  defaultNotFoundComponent: NotFound,
});
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
