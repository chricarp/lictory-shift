import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  Ellipsis,
  ListPlus,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import type { ProjectInput } from "@lictory/shift-contracts";
import { api, read } from "../lib/api.ts";
import { cost, plural } from "../lib/format.ts";
import { client, queries } from "../lib/queries.ts";
import { newJob } from "../shell/new-job-state.ts";
import { BackLink, Page, PageLoading } from "../shell/page.tsx";
import { KeyTile } from "../shell/sidebar.tsx";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, TextInput } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { tabClass } from "../ui/tabs.ts";
import { WorkBand } from "../work/band.tsx";
import { lastDays } from "../settings/usage-days.ts";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { JobRow, rowKeys } from "../work/job-row.tsx";
import { More } from "../ui/more.tsx";
import { inputOf } from "./form.ts";
import { RepositoryFields } from "./repository-fields.tsx";

const route = getRouteApi("/projects/$projectId");

export const refreshProject = (id: string) =>
  Promise.all([
    client.invalidateQueries({ queryKey: ["project", id] }),
    client.invalidateQueries({ queryKey: ["projects"] }),
  ]);
/** The project this page is about, once its frame has loaded it. */
export function useProject() {
  const { projectId } = route.useParams();
  const { data } = useQuery(queries.project(projectId));
  const project = data!;
  return {
    project,
    managed: project.capabilities.includes("manageProject"),
    save: async (json: ProjectInput) => {
      await read(api.projects[":id"].$put({ param: { id: projectId }, json }));
      await refreshProject(projectId);
    },
  };
}

const tabs = [
  { to: "/projects/$projectId", label: "Jobs" },
  { to: "/projects/$projectId/schedules", label: "Schedules", ours: true },
  { to: "/projects/$projectId/rules", label: "Rules" },
  { to: "/projects/$projectId/environment", label: "Environment" },
  { to: "/projects/$projectId/access", label: "Access", ours: true },
] as const;

/** Lictory starts the work of its projects and decides who takes part in it. */
const tabsOf = (project: { managedBy: "shift" | "lictory" }) =>
  tabs.filter((t) => project.managedBy === "shift" || !("ours" in t));

export function ProjectPage() {
  const { projectId } = route.useParams();
  const { data: project, error, refetch } = useQuery(queries.project(projectId));
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editing, setEditing] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname.replace(/\/$/, "") });
  const navigate = useNavigate();
  const back = <BackLink to="/projects" label="Back to projects" />;
  if (!project)
    return error ? (
      <Page title="Project" back={back}>
        <Failed error={error} retry={refetch} />
      </Page>
    ) : (
      <PageLoading />
    );
  const take = (step: "pause" | "resume" | "archive" | "restore", done: string) =>
    act(async () => {
      await read(api.projects[":id"].steps.$post({ param: { id: projectId }, json: { step } }));
      await refreshProject(projectId);
    }, done);
  const managed = project.capabilities.includes("manageProject");
  const canStart =
    project.capabilities.includes("startJob") && !project.archived && project.managedBy === "shift";
  return (
    <Page
      title={project.name}
      back={back}
      heading={
        <span className="flex min-w-0 items-center gap-2.5">
          <KeyTile name={project.key} />
          <span className="truncate">{project.name}</span>
          {project.archived ? (
            <Chip>Archived</Chip>
          ) : (
            project.paused && <Chip tone="attention">Paused</Chip>
          )}
          {project.managedBy === "lictory" && <Chip>Lictory</Chip>}
        </span>
      }
      actions={
        <>
          {managed && !project.archived && project.paused && (
            <Button onClick={() => take("resume", "Resumed")}>
              <Play aria-hidden />
              Resume
            </Button>
          )}
          {canStart && (
            <Button variant="primary" onClick={() => newJob.set({ projectId })}>
              <Plus aria-hidden />
              <span className="max-sm:sr-only">New job</span>
            </Button>
          )}
          {managed && (
            <Menu
              trigger={
                <IconButton label="Project actions">
                  <Ellipsis aria-hidden />
                </IconButton>
              }
            >
              {project.archived ? (
                <>
                  <MenuItem
                    icon={<ArchiveRestore aria-hidden />}
                    onSelect={() => take("restore", "Restored")}
                  >
                    Restore
                  </MenuItem>
                  <MenuItem danger icon={<Trash2 aria-hidden />} onSelect={() => setDeleting(true)}>
                    Delete
                  </MenuItem>
                </>
              ) : (
                <>
                  <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(true)}>
                    Edit
                  </MenuItem>
                  {!project.paused && (
                    <MenuItem
                      icon={<Pause aria-hidden />}
                      onSelect={() => take("pause", "Paused. Running jobs finish.")}
                    >
                      Pause
                    </MenuItem>
                  )}
                  <MenuItem icon={<Archive aria-hidden />} onSelect={() => setArchiving(true)}>
                    Archive
                  </MenuItem>
                </>
              )}
            </Menu>
          )}
        </>
      }
      toolbar={
        <nav aria-label={project.name} className="flex gap-1 overflow-x-auto px-3 md:px-4">
          {tabsOf(project).map(({ to, label }) => (
            <Link
              key={to}
              to={to}
              params={{ projectId }}
              activeOptions={{ exact: true }}
              className={tabClass(pathname === to.replace("$projectId", projectId))}
              activeProps={{ "aria-current": "page" }}
            >
              {label}
            </Link>
          ))}
        </nav>
      }
    >
      <Outlet />
      {editing && <EditProject project={project} onClose={() => setEditing(false)} />}
      <Confirm
        open={archiving}
        onClose={() => setArchiving(false)}
        title={`Archive ${project.name}?`}
        action="Archive"
        run={() => take("archive", "Archived")}
      >
        No new jobs start here. Its history stays, and you can restore it.
      </Confirm>
      <Confirm
        open={deleting}
        onClose={() => setDeleting(false)}
        title={`Delete ${project.name}?`}
        action="Delete project"
        typed={project.key}
        run={async () => {
          await read(api.projects[":id"].$delete({ param: { id: projectId } }));
          await navigate({ to: "/projects" });
          client.removeQueries({ queryKey: ["project", projectId] });
          await client.invalidateQueries({ queryKey: ["projects"] });
        }}
      >
        Its jobs, transcripts, diffs, evidence and schedules go with it. Branches and pull requests
        on the code host stay. This cannot be undone.
      </Confirm>
    </Page>
  );
}

export function ProjectJobs() {
  const { projectId } = route.useParams();
  const jobs = useInfiniteQuery(queries.jobPages({ projectId, limit: 50 }));
  if (jobs.isError && !jobs.data) return <Failed error={jobs.error} retry={jobs.refetch} />;
  if (!jobs.data) return <RowsLoading label="Loading jobs" />;
  const all = jobs.data.pages.flatMap((p) => p.jobs);
  if (!all.length)
    return (
      <>
        <Health />
        <Empty icon={<ListPlus />} title="No jobs yet" />
      </>
    );
  return (
    <div onKeyDown={rowKeys}>
      <WorkBand projectId={projectId} />
      <Health />
      <ul className="border-y">
        {all.map((job) => (
          <JobRow key={job.id} job={job} />
        ))}
      </ul>
      <More query={jobs} />
    </div>
  );
}

/** What would keep a job here from starting or merging, and what a month of work came to. */
function Health() {
  const { project, managed } = useProject();
  const { data: agents } = useQuery(queries.profiles(false));
  const { data: got } = useQuery(queries.outcomes({ ...lastDays(30), projectId: project.id }));
  const agent = agents?.find((a) => a.id === project.defaultProfileId);
  const month = got?.projects[0];
  const wrong = [
    managed &&
      project.managedBy === "shift" &&
      agents &&
      !agent &&
      ({ text: "No agent is chosen for jobs here.", to: "rules" } as const),
    agent?.problem && ({ text: `${agent.name}: ${agent.problem}`, to: "rules" } as const),
    managed &&
      project.managedBy === "shift" &&
      project.policy.autonomy === "autopilot" &&
      !project.effectivePolicy.requiredChecks.length &&
      ({ text: "Autopilot merges nothing until a check is required.", to: "rules" } as const),
  ].filter((w) => !!w);
  return (
    <div className="space-y-2 px-4 py-3 md:px-5">
      {wrong.map((w) => (
        <p
          key={w.text}
          className="tone flex items-center gap-3 rounded-md px-3 py-1.5 text-xs [--tone:var(--warning)]"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">{w.text}</span>
          {managed && (
            <Link
              to={`/projects/$projectId/${w.to}`}
              params={{ projectId: project.id }}
              className="font-medium underline"
            >
              Open
            </Link>
          )}
        </p>
      ))}
      <p className="text-muted-foreground">
        <span className="font-mono text-xs">{project.repository.fullName}</span>
        {month && month.jobs > 0 && (
          <>
            {" · "}
            {plural(month.merged, "change")} merged from {plural(month.jobs, "job")} in 30 days
            {month.costMicroUsd ? `, ${cost(month.costMicroUsd)}` : ""}
          </>
        )}
      </p>
    </div>
  );
}

function EditProject({ project, onClose }: { project: ProjectDetail; onClose: () => void }) {
  const [draft, setDraft] = useState(() => inputOf(project));
  const change = (patch: Partial<ProjectInput>) => setDraft({ ...draft, ...patch });
  return (
    <FormDialog
      title={`Edit ${project.name}`}
      action="Save"
      onClose={onClose}
      run={async () => {
        await read(api.projects[":id"].$put({ param: { id: project.id }, json: draft }));
        await refreshProject(project.id);
        onClose();
      }}
    >
      <div className="flex gap-3">
        <Field label="Name" className="flex-1">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              maxLength={80}
              value={draft.name}
              onChange={(e) => change({ name: e.target.value })}
            />
          )}
        </Field>
        <Field label="Key" className="w-28">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              className="font-mono"
              pattern="[A-Z][A-Z0-9]{1,9}"
              title="2 to 10 capital letters or digits, starting with a letter"
              value={draft.key}
              onChange={(e) => change({ key: e.target.value.toUpperCase() })}
            />
          )}
        </Field>
      </div>
      <RepositoryFields
        value={draft.repository}
        onChange={(repository) => change({ repository })}
      />
    </FormDialog>
  );
}
type ProjectDetail = ReturnType<typeof useProject>["project"];
