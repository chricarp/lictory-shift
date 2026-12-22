import type { ProjectRole } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { UserPlus, X } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { projectRoleLabel } from "../lib/labels.ts";
import { queries } from "../lib/queries.ts";
import { Column } from "../shell/page.tsx";
import { Avatar } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Panel } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { act } from "../ui/toast.tsx";
import { refreshProject, useProject } from "./project.tsx";

const roles = (["maintainer", "developer", "viewer"] as const).map((value) => ({
  value,
  label: projectRoleLabel[value],
}));

export function ProjectMembers() {
  const { project, managed } = useProject();
  const { data: people = [] } = useQuery({ ...queries.candidates(project.id), enabled: managed });
  const [person, setPerson] = useState<string | null>(null);
  const [role, setRole] = useState<ProjectRole>("developer");
  const set = (userId: string, next: ProjectRole | null, done: string) =>
    act(async () => {
      await read(
        api.projects[":id"].members[":userId"].$put({
          param: { id: project.id, userId },
          json: { role: next },
        }),
      );
      await refreshProject(project.id);
    }, done);
  const candidates = people.filter((p) => !project.members.some((m) => m.id === p.id));
  return (
    <Column>
      <Panel title="Members">
        {managed && candidates.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
            <div className="min-w-48 flex-1">
              <Select
                label="Person"
                placeholder="Add a person"
                value={person}
                onChange={setPerson}
                options={candidates.map((p) => ({ value: p.id, label: p.name }))}
              />
            </div>
            <div className="w-36">
              <Select label="Role" value={role} onChange={setRole} options={roles} />
            </div>
            <Button
              variant="solid"
              disabled={!person}
              onClick={async () => {
                if (person && (await set(person, role, "Added"))) setPerson(null);
              }}
            >
              <UserPlus aria-hidden />
              Add
            </Button>
          </div>
        )}
        <ul>
          {project.members.map((m) => (
            <li
              key={m.id}
              className="flex min-h-12 items-center gap-3 border-b px-4 py-1.5 last:border-0"
            >
              <Avatar name={m.name} size="md" />
              <span className="min-w-0 flex-1 truncate font-medium">{m.name}</span>
              {managed ? (
                <>
                  <Select
                    look="quiet"
                    label={`Role of ${m.name}`}
                    value={m.role}
                    onChange={(next) => void set(m.id, next, "Role changed")}
                    options={roles}
                  />
                  <IconButton label={`Remove ${m.name}`} onClick={() => set(m.id, null, "Removed")}>
                    <X aria-hidden />
                  </IconButton>
                </>
              ) : (
                <span className="text-muted-foreground">{projectRoleLabel[m.role]}</span>
              )}
            </li>
          ))}
          {!project.members.length && (
            <li className="px-4 py-6 text-center text-muted-foreground">Nobody was added.</li>
          )}
        </ul>
      </Panel>
      {project.visibility === "organization" && (
        <p className="px-1 text-muted-foreground">
          Everyone else in the organization has the access of their role.
        </p>
      )}
    </Column>
  );
}
