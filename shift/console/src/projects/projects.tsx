import type { ProjectInput } from "@lictory/shift-contracts";
import { projectPolicy } from "@lictory/shift-contracts/projects";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Boxes, Lock, Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, messageOf, read } from "../lib/api.ts";
import { autonomyLabel } from "../lib/labels.ts";
import { client, queries, type Project } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { useNewOnArrival } from "../shell/arrival.ts";
import { Page } from "../shell/page.tsx";
import { KeyTile } from "../shell/sidebar.tsx";
import { Chip, Segmented } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogActions } from "../ui/dialog.tsx";
import { Field, TextInput } from "../ui/form.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { keyFrom, nameFrom } from "./form.ts";
import { ProfileField, RepositoryFields } from "./repository-fields.tsx";

export function ProjectsPage() {
  const { can } = useMe();
  const [archived, setArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  useNewOnArrival(() => setCreating(true));
  const { data, error, refetch } = useQuery(queries.projects(archived));
  const create = can("createProject") && (
    <Button variant="primary" onClick={() => setCreating(true)}>
      <Plus aria-hidden />
      New project
    </Button>
  );
  return (
    <Page
      title="Projects"
      actions={
        <>
          <Segmented
            label="Show"
            value={archived ? "archived" : "active"}
            onChange={(v) => setArchived(v === "archived")}
            options={[
              { value: "active", label: "Active" },
              { value: "archived", label: "Archived" },
            ]}
          />
          {create}
        </>
      }
    >
      {data ? (
        data.length ? (
          <ul>
            {data.map((p) => (
              <ProjectRow key={p.id} project={p} />
            ))}
          </ul>
        ) : (
          <Empty icon={<Boxes />} title={archived ? "Nothing is archived" : "No projects yet"}>
            {!archived && "A project is a repository agents work in."}
          </Empty>
        )
      ) : error ? (
        <Failed error={error} retry={refetch} />
      ) : (
        <RowsLoading label="Loading projects" />
      )}
      {creating && <NewProject onClose={() => setCreating(false)} />}
    </Page>
  );
}
function ProjectRow({ project: p }: { project: Project }) {
  return (
    <li className="border-b">
      <Link
        to="/projects/$projectId"
        params={{ projectId: p.id }}
        className="flex min-h-12 items-center gap-3 px-4 py-2 transition-colors hover:bg-muted/60 focus-inset md:px-5"
      >
        <KeyTile name={p.key} />
        <span className="flex min-w-0 flex-1 items-baseline gap-x-3 max-md:flex-col">
          <span className="flex min-w-0 items-center gap-1.5 font-medium">
            <span className="truncate">{p.name}</span>
            {p.visibility === "private" && (
              <Lock className="size-3 shrink-0 text-muted-foreground" aria-label="Private" />
            )}
          </span>
          <span className="max-w-full min-w-0 truncate font-mono text-xs text-muted-foreground">
            {p.repository.fullName}
          </span>
        </span>
        {p.paused && <Chip tone="attention">Paused</Chip>}
        {p.managedBy === "lictory" ? (
          <Chip>Lictory</Chip>
        ) : (
          <span className="w-16 text-right text-xs text-muted-foreground">
            {autonomyLabel[p.policy.autonomy]}
          </span>
        )}
      </Link>
    </li>
  );
}

const fresh = (): ProjectInput => ({
  name: "",
  key: "",
  visibility: "organization",
  repository: { connectionId: null, fullName: "", cloneUrl: "", defaultBranch: "main" },
  defaultProfileId: null,
  instructions: "",
  setupCommand: null,
  policy: projectPolicy.parse({}),
});
/** A repository agents work in. Choosing it fills in the rest. */
export function NewProject({ onClose, onMade }: { onClose: () => void; onMade?: () => void }) {
  const navigate = useNavigate();
  const [draft, setDraft] = useState(fresh);
  // What a person typed stays, whichever repository they choose afterwards.
  const [ownName, setOwnName] = useState<string | null>(null);
  const [ownKey, setOwnKey] = useState<string | null>(null);
  const [ownAgent, setOwnAgent] = useState<string | null | undefined>(undefined);
  const { data: agents = [] } = useQuery(queries.profiles(false));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const name = ownName ?? nameFrom(draft.repository.fullName);
  const key = ownKey ?? keyFrom(name);
  const shared = agents.filter((a) => !a.owner);
  const defaultProfileId =
    ownAgent === undefined ? ((shared.find((a) => !a.problem) ?? shared[0])?.id ?? null) : ownAgent;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const project = await read(
        api.projects.$post({ json: { ...draft, name, key, defaultProfileId } }),
      );
      await client.invalidateQueries({ queryKey: ["projects"] });
      onClose();
      if (onMade) return onMade();
      void navigate({ to: "/projects/$projectId", params: { projectId: project.id } });
    } catch (error) {
      setProblem(messageOf(error));
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title="New project">
      <form id="new-project" onSubmit={submit} className="space-y-4">
        <RepositoryFields
          isNew
          value={draft.repository}
          onChange={(repository) => setDraft({ ...draft, repository })}
        />
        <div className="flex gap-3">
          <Field label="Name" className="flex-1">
            {(wiring) => (
              <TextInput
                wiring={wiring}
                required
                maxLength={80}
                value={name}
                onChange={(e) => setOwnName(e.target.value)}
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
                value={key}
                onChange={(e) => setOwnKey(e.target.value.toUpperCase())}
              />
            )}
          </Field>
        </div>
        <ProfileField label="Agent" none="None" value={defaultProfileId} onChange={setOwnAgent} />
        <DialogActions problem={problem}>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy}>
            Create project
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
