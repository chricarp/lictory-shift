import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  Ellipsis,
  Pause,
  Pencil,
  Play,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import type { ProjectInput } from "@lictory/shift-contracts";
import { api, read } from "../lib/api.ts";
import { client, queries, type Project } from "../lib/queries.ts";
import { Page, PageLoading } from "../shell/page.tsx";
import { KeyTile } from "../shell/sidebar.tsx";
import { Chip } from "../ui/bits.tsx";
import { Button, buttonClass, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, TextInput } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { tabClass } from "../ui/tabs.ts";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { Failed } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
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
  { to: "/projects/$projectId/rules", label: "Rules" },
  { to: "/projects/$projectId/schedules", label: "Automation", ours: true },
  { to: "/projects/$projectId/environment", label: "Environment", managed: true },
  { to: "/projects/$projectId/access", label: "Access" },
] as const;

/** Lictory starts the work of its projects. */
const tabsOf = ({ managedBy, capabilities }: Pick<Project, "managedBy" | "capabilities">) =>
  tabs.filter(
    (t) =>
      (managedBy === "shift" || !("ours" in t)) &&
      (capabilities.includes("manageProject") || !("managed" in t)),
  );

/** What is configured for a project. Its jobs are Work, filtered by it. */
export function ProjectPage() {
  const { projectId } = route.useParams();
  const { data: project, error, refetch } = useQuery(queries.project(projectId));
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editing, setEditing] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname.replace(/\/$/, "") });
  const navigate = useNavigate();
  const back = (
    <Link
      to="/"
      search={{ project: projectId }}
      aria-label="Jobs of this project"
      title="Jobs of this project"
      className={buttonClass("ghost", "icon", "-ml-1.5")}
    >
      <ChevronLeft aria-hidden />
    </Link>
  );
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
