import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
} from "@tanstack/react-router";
import { client, queries } from "./lib/queries.ts";
import { Root } from "./shell/root.tsx";
import { NotFound, PageFailed, PageLoading } from "./shell/page.tsx";
import { Work } from "./work/work.tsx";

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
export type WorkSearch = {
  q?: string | undefined;
  project?: string | undefined;
  mine?: true | undefined;
};

export const jobTabs = ["review", "activity", "compare"] as const;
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
  component: lazyRouteComponent(() => import("./job/job.tsx"), "JobPage"),
  validateSearch: (search: Record<string, unknown>): { view?: JobTab | undefined } => {
    const view = jobTabs.find((tab) => tab === search.view);
    return view ? { view } : {};
  },
  loader: ({ params }) => void client.prefetchQuery(queries.job(params.jobId)),
});
const projects = createRoute({
  getParentRoute: () => root,
  path: "/projects",
  component: lazyRouteComponent(() => import("./projects/projects.tsx"), "ProjectsPage"),
});
const project = createRoute({
  getParentRoute: () => root,
  path: "/projects/$projectId",
  component: lazyRouteComponent(() => import("./projects/project.tsx"), "ProjectPage"),
  loader: ({ params }) => void client.prefetchQuery(queries.project(params.projectId)),
});
const projectJobs = createRoute({
  getParentRoute: () => project,
  path: "/",
  component: lazyRouteComponent(() => import("./projects/project.tsx"), "ProjectJobs"),
});
const projectSettings = createRoute({
  getParentRoute: () => project,
  path: "/settings",
  component: lazyRouteComponent(() => import("./projects/project.tsx"), "ProjectSettings"),
});
const projectPolicy = createRoute({
  getParentRoute: () => project,
  path: "/policy",
  component: lazyRouteComponent(() => import("./projects/policy.tsx"), "ProjectPolicy"),
});
const projectSchedules = createRoute({
  getParentRoute: () => project,
  path: "/schedules",
  component: lazyRouteComponent(() => import("./projects/schedules.tsx"), "ProjectSchedules"),
});
const projectMembers = createRoute({
  getParentRoute: () => project,
  path: "/members",
  component: lazyRouteComponent(() => import("./projects/members.tsx"), "ProjectMembers"),
});
const fleet = createRoute({
  getParentRoute: () => root,
  path: "/machines",
  component: lazyRouteComponent(() => import("./fleet/fleet.tsx"), "FleetPage"),
});
/** Shown by the root in place of the app. */
const links = ["/setup", "/invite", "/reset-password"].map((path) =>
  createRoute({ getParentRoute: () => root, path }),
);
const settings = createRoute({
  getParentRoute: () => root,
  path: "/settings",
  component: lazyRouteComponent(() => import("./settings/settings.tsx"), "SettingsPage"),
});
const settingsIndex = createRoute({
  getParentRoute: () => settings,
  path: "/",
  component: lazyRouteComponent(() => import("./settings/settings.tsx"), "SettingsSection"),
});
const settingsSection = createRoute({
  getParentRoute: () => settings,
  path: "/$section",
  component: lazyRouteComponent(() => import("./settings/settings.tsx"), "SettingsSection"),
});

export const router = createRouter({
  routeTree: root.addChildren([
    work,
    job,
    projects,
    project.addChildren([
      projectJobs,
      projectSchedules,
      projectSettings,
      projectPolicy,
      projectMembers,
    ]),
    fleet,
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
