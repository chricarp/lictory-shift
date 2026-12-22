import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, Outlet, useNavigate } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  Ellipsis,
  ListPlus,
  Pause,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import type { ProjectInput } from "@lictory/shift-contracts";
import { api, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { client, queries } from "../lib/queries.ts";
import { newJob } from "../shell/new-job-state.ts";
import { BackLink, Column, Page, PageLoading } from "../shell/page.tsx";
import { KeyTile } from "../shell/sidebar.tsx";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, Panel, SettingsForm, TextArea, TextInput } from "../ui/form.tsx";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { JobRow, rowKeys } from "../work/job-row.tsx";
import { More } from "../work/work.tsx";
import { inputOf } from "./form.ts";
import { ProfileField, RepositoryFields } from "./repository-fields.tsx";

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
  { to: "/projects/$projectId/schedules", label: "Schedules" },
  { to: "/projects/$projectId/settings", label: "Settings" },
  { to: "/projects/$projectId/policy", label: "Policy" },
  { to: "/projects/$projectId/members", label: "Members" },
] as const;

export function ProjectPage() {
  const { projectId } = route.useParams();
  const { data: project, error, refetch } = useQuery(queries.project(projectId));
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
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
          {tabs.map(({ to, label }) => (
            <Link
              key={to}
              to={to}
              params={{ projectId }}
              activeOptions={{ exact: true }}
              className={cn(
                "relative flex h-9 items-center rounded-md px-2 font-medium text-muted-foreground hover:text-foreground focus-inset",
              )}
              activeProps={{
                className:
                  "text-foreground! after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-ink",
                "aria-current": "page",
              }}
            >
              {label}
            </Link>
          ))}
        </nav>
      }
    >
      <Outlet />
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
  if (!all.length) return <Empty icon={<ListPlus />} title="No jobs yet" />;
  return (
    <div onKeyDown={rowKeys}>
      <ul className="border-b">
        {all.map((job) => (
          <JobRow key={job.id} job={job} />
        ))}
      </ul>
      <More query={jobs} />
    </div>
  );
}

export function ProjectSettings() {
  const { project, managed, save } = useProject();
  return (
    <Column>
      <SettingsForm value={inputOf(project)} save={save} readOnly={!managed}>
        {(draft, change) => (
          <>
            <Panel title="General">
              <div className="space-y-4 p-4">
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
                <Field label="Visible to">
                  {({ id }) => (
                    <Select
                      id={id}
                      disabled={!managed}
                      value={draft.visibility}
                      onChange={(visibility) => change({ visibility })}
                      options={[
                        { value: "organization", label: "Everyone in the organization" },
                        { value: "private", label: "Project members and owners" },
                      ]}
                    />
                  )}
                </Field>
              </div>
            </Panel>
            <Panel title="Repository">
              <div className="space-y-4 p-4">
                <RepositoryFields
                  value={draft.repository}
                  onChange={(repository) => change({ repository })}
                />
              </div>
            </Panel>
            <Panel title="Agent">
              <div className="space-y-4 p-4">
                <ProfileField
                  label="Default profile"
                  none="None"
                  value={draft.defaultProfileId}
                  onChange={(defaultProfileId) => change({ defaultProfileId })}
                />
                <Field label="Instructions" optional hint="Every job starts with these.">
                  {(wiring) => (
                    <TextArea
                      wiring={wiring}
                      rows={6}
                      maxLength={20_000}
                      value={draft.instructions}
                      onChange={(e) => change({ instructions: e.target.value })}
                    />
                  )}
                </Field>
                <Field label="Setup command" optional hint="Runs in the sandbox before the agent.">
                  {(wiring) => (
                    <TextArea
                      wiring={wiring}
                      rows={2}
                      className="min-h-9! font-mono text-xs!"
                      spellCheck={false}
                      placeholder="pnpm install"
                      value={draft.setupCommand ?? ""}
                      onChange={(e) => change({ setupCommand: e.target.value || null })}
                    />
                  )}
                </Field>
              </div>
            </Panel>
          </>
        )}
      </SettingsForm>
    </Column>
  );
}
