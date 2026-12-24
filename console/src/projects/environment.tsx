import {
  serviceKinds,
  serviceVariables,
  type McpServer,
  type ProjectEnvironment as Environment,
  type ProjectEnvironmentView,
  type ProjectSecretView,
  type ProjectService,
} from "@lictory/shift-contracts/environment";
import { useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Ellipsis,
  KeyRound,
  Pencil,
  Plus,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { client, queries } from "../lib/queries.ts";
import { Column } from "../shell/page.tsx";
import { since } from "../lib/format.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, lines, Panel, SettingsForm, TextArea, TextInput } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Row } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { fromPairs, toPairs } from "./environment-form.ts";
import { inputOf } from "./form.ts";
import { useProject } from "./project.tsx";

/** What a job finds around the repository: how it is set up, what runs beside it, and its secrets. */
export function ProjectEnvironment() {
  const { project, managed, save } = useProject();
  const { data, error, refetch } = useQuery({
    ...queries.environment(project.id),
    enabled: managed,
  });
  if (!managed)
    return <Empty title="No access to the environment">Ask a maintainer of the project.</Empty>;
  if (!data)
    return error ? (
      <Failed error={error} retry={refetch} />
    ) : (
      <RowsLoading rows={4} label="Loading the environment" />
    );
  const { secrets, ...environment } = data;
  const put = async (patch: Partial<Environment>) => {
    const { image, services, mcpServers, skills } = { ...environment, ...patch };
    const saved = await read(
      api.projects[":id"].environment.$put({
        param: { id: project.id },
        json: { image, services, mcpServers, skills },
      }),
    );
    client.setQueryData(queries.environment(project.id).queryKey, saved);
  };
  return (
    <Column>
      <SettingsForm
        value={{
          image: environment.image,
          services: environment.services,
          setupCommand: project.setupCommand,
        }}
        save={async ({ setupCommand, image, services }) => {
          if (setupCommand !== project.setupCommand)
            await save({ ...inputOf(project), setupCommand });
          await put({ image: image?.trim() || null, services });
        }}
      >
        {(draft, change) => (
          <Panel title="Before the agent starts">
            <div className="space-y-4 p-4">
              <Field label="Setup command" optional hint="Runs in the job's container.">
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
              <Field
                label="Image"
                optional
                hint="Without one: what the repository's devcontainer.json names, or else Shift's own."
              >
                {(wiring) => (
                  <TextInput
                    wiring={wiring}
                    className="font-mono text-xs!"
                    spellCheck={false}
                    autoCapitalize="off"
                    maxLength={400}
                    placeholder="registry.example.com/team/image:tag"
                    value={draft.image ?? ""}
                    onChange={(e) => change({ image: e.target.value || null })}
                  />
                )}
              </Field>
              <Services value={draft.services} onChange={(services) => change({ services })} />
            </div>
          </Panel>
        )}
      </SettingsForm>
      <Secrets projectId={project.id} secrets={secrets} />
      <Tools servers={environment.mcpServers} save={(mcpServers) => put({ mcpServers })} />
      <Skills skills={environment.skills} save={(skills) => put({ skills })} />
    </Column>
  );
}

const kinds = [
  ...Object.entries(serviceKinds).map(([value, { label }]) => ({
    value: value as ProjectService["kind"],
    label,
  })),
  { value: "image" as const, label: "Another image" },
];
function Services({
  value,
  onChange,
}: {
  value: readonly ProjectService[];
  onChange: (value: ProjectService[]) => void;
}) {
  const edit = (i: number, patch: Partial<ProjectService>) =>
    onChange(value.map((s, n) => (n === i ? { ...s, ...patch } : s)));
  return (
    <div role="group" aria-label="Services" className="space-y-2">
      <p className="text-xs font-medium">Services</p>
      {value.map((s, i) => {
        const usual = s.kind === "image" ? null : serviceKinds[s.kind];
        return (
          <div
            key={i}
            className="grid grid-cols-[minmax(0,1fr)_6rem_auto] items-center gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_6rem_auto]"
          >
            <div className="max-sm:col-span-2">
              <Select
                label={`Service ${i + 1}`}
                value={s.kind}
                onChange={(kind) => edit(i, { kind, image: null, port: null, environment: {} })}
                options={kinds}
              />
            </div>
            <TextInput
              aria-label={`Image of service ${i + 1}`}
              required={!usual}
              spellCheck={false}
              className="font-mono text-xs! max-sm:order-1 max-sm:col-span-1"
              placeholder={usual?.image ?? "image:tag"}
              value={s.image ?? ""}
              onChange={(e) => edit(i, { image: e.target.value || null })}
            />
            <TextInput
              aria-label={`Port of service ${i + 1}`}
              required={!usual}
              type="number"
              min={1}
              max={65_535}
              className="max-sm:order-1"
              placeholder={usual ? String(usual.port) : "Port"}
              value={s.port ?? ""}
              onChange={(e) => edit(i, { port: e.target.valueAsNumber || null })}
            />
            <IconButton
              label={`Remove service ${i + 1}`}
              className="size-9!"
              onClick={() => onChange(value.filter((_, n) => n !== i))}
            >
              <X aria-hidden />
            </IconButton>
          </div>
        );
      })}
      {value.length < 6 && (
        <Button
          size="sm"
          onClick={() =>
            onChange([...value, { kind: "postgres", image: null, port: null, environment: {} }])
          }
        >
          <Plus aria-hidden />
          Add service
        </Button>
      )}
      {value.some((s) => s.kind !== "image") && (
        <p className="text-xs leading-5 text-muted-foreground">
          The setup command and the agent find{" "}
          {value
            .flatMap((s) => Object.keys(serviceVariables([s])).slice(0, 1))
            .map((name, i) => (
              <span key={name}>
                {i > 0 && ", "}
                <code className="font-mono">{name}</code>
              </span>
            ))}
          .
        </p>
      )}
    </div>
  );
}

const scopes = [
  {
    value: "setup",
    label: "Setup only",
    note: "Not given to the agent. Setup may not leave it in a file",
  },
  { value: "agent", label: "Setup and agent", note: "The agent can read it" },
] as const;
function Secrets({
  projectId,
  secrets,
}: {
  projectId: string;
  secrets: readonly ProjectSecretView[];
}) {
  const [editing, setEditing] = useState<ProjectSecretView | "new" | null>(null);
  const [removing, setRemoving] = useState<ProjectSecretView | null>(null);
  const refresh = () =>
    client.invalidateQueries({ queryKey: ["project", projectId, "environment"] });
  return (
    <Panel
      title="Secrets"
      action={
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus aria-hidden />
          Add secret
        </Button>
      }
    >
      {secrets.length ? (
        <ul>
          {secrets.map((s) => (
            <Row
              key={s.name}
              icon={<KeyRound aria-hidden />}
              title={<span className="font-mono text-xs">{s.name}</span>}
              meta={<>Set {since(s.updatedAt)}</>}
            >
              <Chip icon={s.scope === "agent" && <TriangleAlert aria-hidden />}>
                {scopes.find((x) => x.value === s.scope)!.label}
              </Chip>
              <Menu
                trigger={
                  <IconButton label={`Actions for ${s.name}`} className="-mr-2">
                    <Ellipsis aria-hidden />
                  </IconButton>
                }
              >
                <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(s)}>
                  Change
                </MenuItem>
                <MenuLine />
                <MenuItem danger icon={<Trash2 aria-hidden />} onSelect={() => setRemoving(s)}>
                  Delete
                </MenuItem>
              </Menu>
            </Row>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-muted-foreground">
          None. A setup that installs private packages needs its token here.
        </p>
      )}
      {editing && (
        <EditSecret
          projectId={projectId}
          secret={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={refresh}
        />
      )}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Delete ${removing?.name}?`}
        action="Delete"
        run={async () => {
          await read(
            api.projects[":id"].secrets[":name"].$delete({
              param: { id: projectId, name: removing!.name },
            }),
          );
          await refresh();
        }}
      >
        The next job starts without it.
      </Confirm>
    </Panel>
  );
}
function EditSecret({
  projectId,
  secret,
  onClose,
  onSaved,
}: {
  projectId: string;
  secret: ProjectSecretView | null;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
}) {
  const [name, setName] = useState(secret?.name ?? "");
  const [value, setValue] = useState("");
  const [scope, setScope] = useState<ProjectSecretView["scope"]>(secret?.scope ?? "setup");
  return (
    <FormDialog
      title={secret ? `Change ${secret.name}` : "Add secret"}
      action="Save"
      onClose={onClose}
      run={async () => {
        await read(
          api.projects[":id"].secrets[":name"].$put({
            param: { id: projectId, name },
            json: { scope, ...(value && { value }) },
          }),
        );
        await onSaved();
        onClose();
      }}
    >
      {!secret && (
        <Field label="Name">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              autoFocus
              spellCheck={false}
              className="font-mono"
              pattern="[A-Z_][A-Z0-9_]{0,79}"
              title="Capital letters, digits and underscores"
              placeholder="NPM_TOKEN"
              value={name}
              onChange={(e) => setName(e.target.value.toUpperCase())}
            />
          )}
        </Field>
      )}
      <Field
        label="Value"
        optional={secret !== null}
        hint={secret ? "Empty keeps the stored one." : "Hidden in every log. Not shown again."}
      >
        {(wiring) => (
          <TextArea
            wiring={wiring}
            required={!secret}
            minLength={8}
            maxLength={20_000}
            rows={2}
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs! [-webkit-text-security:disc]"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        )}
      </Field>
      <Field label="Who can read it">
        {({ id }) => <Select id={id} value={scope} onChange={setScope} options={scopes} />}
      </Field>
    </FormDialog>
  );
}

function Tools({
  servers,
  save,
}: {
  servers: Environment["mcpServers"];
  save: (servers: Environment["mcpServers"]) => Promise<void>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const without = (name: string) =>
    Object.fromEntries(Object.entries(servers).filter(([n]) => n !== name));
  return (
    <Panel
      title="Tools (MCP servers)"
      action={
        <Button size="sm" onClick={() => setEditing("")}>
          <Plus aria-hidden />
          Add tool
        </Button>
      }
    >
      {Object.keys(servers).length ? (
        <ul>
          {Object.entries(servers).map(([name, server]) => (
            <Row
              key={name}
              icon={<Wrench aria-hidden />}
              title={name}
              meta={
                <span className="font-mono">
                  {"url" in server ? server.url : server.command.join(" ")}
                </span>
              }
            >
              <IconButton label={`Edit ${name}`} onClick={() => setEditing(name)}>
                <Pencil aria-hidden />
              </IconButton>
              <IconButton label={`Remove ${name}`} onClick={() => setRemoving(name)}>
                <Trash2 aria-hidden />
              </IconButton>
            </Row>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-muted-foreground">
          None. Every agent of the project gets what stands here.
        </p>
      )}
      {editing !== null && (
        <EditTool
          name={editing}
          server={servers[editing] ?? null}
          onClose={() => setEditing(null)}
          save={(name, server) => save({ ...without(editing), [name]: server })}
        />
      )}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing}?`}
        action="Remove"
        run={() => save(without(removing!))}
      />
    </Panel>
  );
}
function EditTool({
  name: first,
  server,
  onClose,
  save,
}: {
  name: string;
  server: McpServer | null;
  onClose: () => void;
  save: (name: string, server: McpServer) => Promise<void>;
}) {
  const remote = server !== null && "url" in server;
  const [name, setName] = useState(first);
  const [kind, setKind] = useState<"command" | "url">(remote ? "url" : "command");
  const [address, setAddress] = useState(
    server ? ("url" in server ? server.url : server.command.join("\n")) : "",
  );
  const [pairs, setPairs] = useState(
    toPairs(server ? ("url" in server ? server.headers : server.environment) : {}),
  );
  return (
    <FormDialog
      title={first ? `Edit ${first}` : "Add tool"}
      action="Save"
      width="max-w-lg"
      onClose={onClose}
      run={async () => {
        await save(
          name,
          kind === "url"
            ? { url: address.trim(), headers: fromPairs(pairs) }
            : { command: lines(address), environment: fromPairs(pairs) },
        );
        onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              autoFocus={!first}
              spellCheck={false}
              autoCapitalize="off"
              pattern="[a-z][a-z0-9\-]{0,47}"
              title="Small letters, digits and hyphens"
              placeholder="issue-tracker"
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
            />
          )}
        </Field>
        <Field label="Runs">
          {({ id }) => (
            <Select
              id={id}
              value={kind}
              onChange={setKind}
              options={[
                { value: "command", label: "In the job's container" },
                { value: "url", label: "At an address" },
              ]}
            />
          )}
        </Field>
      </div>
      {kind === "url" ? (
        <Field label="Address">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              type="url"
              spellCheck={false}
              placeholder="https://mcp.example.com"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          )}
        </Field>
      ) : (
        <Field label="Command" hint="One part per line.">
          {(wiring) => (
            <TextArea
              wiring={wiring}
              required
              rows={3}
              spellCheck={false}
              className="font-mono text-xs!"
              placeholder={"npx\n-y\n@example/mcp-server"}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          )}
        </Field>
      )}
      <Field
        label={kind === "url" ? "Headers" : "Variables"}
        optional
        hint={
          <>
            One NAME=value per line. <code className="font-mono">{"${TOKEN}"}</code> stands for the
            secret of that name.
          </>
        }
      >
        {(wiring) => (
          <TextArea
            wiring={wiring}
            rows={2}
            spellCheck={false}
            className="font-mono text-xs!"
            placeholder={kind === "url" ? "Authorization=Bearer ${TOKEN}" : "API_TOKEN=${TOKEN}"}
            value={pairs}
            onChange={(e) => setPairs(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}

type Skill = ProjectEnvironmentView["skills"][number];
function Skills({
  skills,
  save,
}: {
  skills: readonly Skill[];
  save: (skills: Skill[]) => Promise<void>;
}) {
  const [editing, setEditing] = useState<Skill | "new" | null>(null);
  const [removing, setRemoving] = useState<Skill | null>(null);
  const others = (one: Skill | "new") => skills.filter((s) => s !== one);
  return (
    <Panel
      title="Skills"
      action={
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus aria-hidden />
          Add skill
        </Button>
      }
    >
      {skills.length ? (
        <ul>
          {skills.map((s) => (
            <Row
              key={s.name}
              icon={<BookOpen aria-hidden />}
              title={s.name}
              meta={<span className="line-clamp-1">{s.text}</span>}
            >
              <IconButton label={`Edit ${s.name}`} onClick={() => setEditing(s)}>
                <Pencil aria-hidden />
              </IconButton>
              <IconButton label={`Remove ${s.name}`} onClick={() => setRemoving(s)}>
                <Trash2 aria-hidden />
              </IconButton>
            </Row>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-muted-foreground">
          None. Agents load a skill when a task calls for it.
        </p>
      )}
      {editing && (
        <EditSkill
          skill={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          save={(skill) => save([...others(editing), skill])}
        />
      )}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.name}?`}
        action="Remove"
        run={() => save(others(removing!))}
      />
    </Panel>
  );
}
function EditSkill({
  skill,
  onClose,
  save,
}: {
  skill: Skill | null;
  onClose: () => void;
  save: (skill: Skill) => Promise<void>;
}) {
  const [name, setName] = useState(skill?.name ?? "");
  const [text, setText] = useState(skill?.text ?? "");
  return (
    <FormDialog
      title={skill ? `Edit ${skill.name}` : "Add skill"}
      action="Save"
      width="max-w-xl"
      onClose={onClose}
      run={async () => {
        await save({ name, text });
        onClose();
      }}
    >
      <Field label="Name">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            autoFocus={!skill}
            spellCheck={false}
            autoCapitalize="off"
            pattern="[a-z][a-z0-9\-]{0,47}"
            title="Small letters, digits and hyphens"
            placeholder="database-migrations"
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase())}
          />
        )}
      </Field>
      <Field label="Instructions" hint="Say in the first line when to use it.">
        {(wiring) => (
          <TextArea
            wiring={wiring}
            required
            rows={10}
            maxLength={40_000}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}
