import {
  codingTools,
  codingToolIds,
  codingToolOptions,
  runtimeModes,
  type CodingTool,
  type CodingToolOption,
  type RuntimeMode,
} from "@lictory/shift-contracts/profiles";
import { useQuery } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Bot, Ellipsis, Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { SignInLink } from "../fleet/sign-in-link.tsx";
import { api, read } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import { runtimeModeLabel } from "../lib/labels.ts";
import { queries, refreshSettings } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Segmented } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Checks, Field, flip, More, Panel, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { Row, Rows } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Empty } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { optionsOf, optionsText } from "./model-form.ts";

type Agent = Awaited<ReturnType<NonNullable<ReturnType<typeof queries.agents>["queryFn"]>>>[number];
type Connection = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.models>["queryFn"]>>
>[number];

export default function Agents() {
  const { can } = useMe();
  const [archived, setArchived] = useState(false);
  const query = useQuery(queries.agents(archived));
  const { data: connections } = useQuery(queries.models());
  const [editing, setEditing] = useState<Agent | "new" | null>(null);
  // Without the right to shared agents, only one on a connection of one's own can be made.
  const may = can("manageAgents") || connections?.some((c) => c.owner && c.settings);
  const add = may && connections && connections.some((c) => c.settings && c.enabled) && (
    <Button size="sm" onClick={() => setEditing("new")}>
      <Plus aria-hidden />
      New agent
    </Button>
  );
  const take = (p: Agent, step: "archive" | "restore") =>
    act(
      async () => {
        await read(api.agents[":id"].steps.$post({ param: { id: p.id }, json: { step } }));
        await refreshSettings();
      },
      step === "archive" ? `${p.name} is archived` : `${p.name} is back`,
    );
  return (
    <>
      <Panel
        title="Agents"
        action={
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
            {query.data && (query.data.length > 0 || archived) && add}
          </>
        }
      >
        <Rows
          query={query}
          empty={
            archived ? (
              "Nothing is archived."
            ) : (
              <Empty icon={<Bot />} title="No agents yet" action={add || undefined}>
                {connections?.some((c) => c.settings && c.enabled)
                  ? "A coding tool, its model and how it works."
                  : "Connect a model first."}
              </Empty>
            )
          }
        >
          {(p) => (
            <Row
              key={p.id}
              title={p.name}
              faded={p.archived}
              meta={
                <>
                  {[
                    codingTools[p.codingTool].label,
                    p.model,
                    p.connection?.name,
                    runtimeModeLabel[p.runtimeMode],
                    p.owner && `Only ${p.owner.name}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  {/* A full fleet is not worth a word here: its jobs start by themselves. */}
                  {!p.archived && (p.problem || (p.wait && p.wait.on !== "slot")) && (
                    <span className="block text-destructive">{p.problem ?? p.wait!.text}</span>
                  )}
                </>
              }
            >
              {!p.archived && <SignInLink wait={p.wait} />}
              {p.steps.length > 0 && (
                <Menu
                  trigger={
                    <IconButton label={`Actions for ${p.name}`} className="-mr-2">
                      <Ellipsis aria-hidden />
                    </IconButton>
                  }
                >
                  {p.steps.includes("update") && (
                    <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(p)}>
                      Edit
                    </MenuItem>
                  )}
                  {p.steps.includes("archive") && (
                    <MenuItem icon={<Archive aria-hidden />} onSelect={() => take(p, "archive")}>
                      Archive
                    </MenuItem>
                  )}
                  {p.steps.includes("restore") && (
                    <MenuItem
                      icon={<ArchiveRestore aria-hidden />}
                      onSelect={() => take(p, "restore")}
                    >
                      Restore
                    </MenuItem>
                  )}
                </Menu>
              )}
            </Row>
          )}
        </Rows>
      </Panel>
      {editing && connections && (
        <EditAgent
          agent={editing === "new" ? null : editing}
          connections={connections}
          shared={can("manageAgents")}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

const tools = codingToolIds.map((value) => ({ value, label: codingTools[value].label }));
const modes = runtimeModes.map((value) => ({
  value,
  label: runtimeModeLabel[value],
  note: {
    "full-access": "Its container is the limit",
    "auto-accept-edits": "Asks a person before commands. Guides the agent, is no limit",
  }[value],
}));
/** Whether this agent can work through this connection. The API decides again. */
const fits = (codingTool: CodingTool, { settings }: Connection) =>
  settings !== null &&
  (settings.codingTool
    ? settings.codingTool === codingTool
    : settings.wires.some((w) => (codingTools[codingTool].wires as readonly string[]).includes(w)));
const SELF = "";

function EditAgent({
  agent,
  connections,
  shared,
  onClose,
}: {
  agent: Agent | null;
  connections: readonly Connection[];
  shared: boolean;
  onClose: () => void;
}) {
  const usable = (codingTool: CodingTool) =>
    connections.filter(
      (c) =>
        fits(codingTool, c) && (c.owner ? !agent || agent.owner !== null : shared && !agent?.owner),
    );
  const first = tools.find((a) => usable(a.value).length)?.value ?? "claude";
  const [name, setName] = useState(agent?.name ?? codingTools[first].label);
  const [codingTool, setCodingTool] = useState<CodingTool>(agent?.codingTool ?? first);
  const [connectionId, setConnectionId] = useState(
    agent ? agent.connectionId : (usable(first)[0]?.id ?? null),
  );
  const choices = usable(codingTool);
  const connection = choices.find((c) => c.id === connectionId) ?? null;
  const models = connection?.settings?.models ?? [];
  const [model, setModel] = useState(agent ? agent.model : (models[0]?.id ?? null));
  const { data: agents } = useQuery(queries.agents(false));
  const [helpers, setHelpers] = useState<readonly string[]>(agent?.helpers ?? []);
  const [options, setOptions] = useState<Record<string, string | boolean>>(agent?.options ?? {});
  const [free, setFree] = useState(optionsText(agent?.options ?? {}));
  const [mode, setMode] = useState<RuntimeMode>(agent?.runtimeMode ?? "full-access");
  const [minutes, setMinutes] = useState(String(agent?.maxMinutes ?? 120));
  const known = codingToolOptions[codingTool];
  // One person's own agent helps only their own.
  const candidates = (agents ?? []).filter(
    (p) => p.id !== agent?.id && (!p.owner || p.owner.id === connection?.owner?.id),
  );
  const connect = (next: Connection | null) => {
    setConnectionId(next?.id ?? null);
    const offered = next?.settings?.models ?? [];
    if (!offered.some((m) => m.id === model)) setModel(offered[0]?.id ?? null);
  };
  const chooseAgent = (next: CodingTool) => {
    if (name === codingTools[codingTool].label) setName(codingTools[next].label);
    setCodingTool(next);
    setOptions({});
    setFree("");
    const others = usable(next);
    if (!others.some((c) => c.id === connectionId)) connect(others[0] ?? null);
  };
  return (
    <FormDialog
      title={agent ? `Edit ${agent.name}` : "New agent"}
      action={agent ? "Save" : "Create"}
      width="max-w-xl"
      onClose={onClose}
      run={async () => {
        const json = {
          name,
          codingTool,
          connectionId: connection?.id ?? null,
          model: model?.trim() || null,
          helpers: helpers.filter((h) => candidates.some((c) => c.id === h)),
          options: known ? options : optionsOf(free),
          runtimeMode: mode,
          maxMinutes: Number(minutes),
        };
        await read(
          agent
            ? api.agents[":id"].$put({ param: { id: agent.id }, json })
            : api.agents.$post({ json }),
        );
        await refreshSettings();
        onClose();
      }}
    >
      <Field label="Name">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Coding tool">
          {({ id }) => (
            <Select
              id={id}
              value={codingTool}
              onChange={chooseAgent}
              options={tools.map((tool) => ({
                ...tool,
                ...(tool.value !== codingTool &&
                  !usable(tool.value).length && {
                    disabled: true,
                    note: "Nothing connected has models for it",
                  }),
              }))}
            />
          )}
        </Field>
        <Field label="Models from">
          {({ id }) => (
            <Select
              id={id}
              value={connection?.id ?? null}
              onChange={(next) => connect(choices.find((c) => c.id === next) ?? null)}
              options={choices.map((c) => ({
                value: c.id,
                label: c.name,
                ...(c.owner && { note: "Only for your own work" }),
              }))}
            />
          )}
        </Field>
      </div>
      <Field label="Model" optional={!models.length}>
        {(wiring) =>
          models.length ? (
            <Select
              id={wiring.id}
              value={model}
              onChange={setModel}
              options={models.map((m) => ({
                value: m.id,
                label: m.id,
                ...(m.label && m.label !== m.id && { note: m.label }),
              }))}
            />
          ) : (
            <TextInput
              wiring={wiring}
              spellCheck={false}
              autoCapitalize="off"
              maxLength={200}
              placeholder="The agent's default"
              value={model ?? ""}
              onChange={(e) => setModel(e.target.value || null)}
            />
          )
        }
      </Field>
      <Field label="Works">
        {({ id }) => <Select id={id} value={mode} onChange={setMode} options={modes} />}
      </Field>
      <More
        label="Reasoning, helpers and time"
        said={[
          ...Object.values(options).filter((v) => typeof v === "string"),
          helpers.length > 0 && plural(helpers.length, "helper"),
          `${minutes} minutes at most`,
        ]
          .filter(Boolean)
          .join(", ")}
      >
        {known ? (
          <div className="grid gap-4 sm:grid-cols-2">
            {known.map((option) => (
              <OptionField
                key={option.id}
                option={option}
                value={options[option.id]}
                onChange={(value) => {
                  const { [option.id]: _, ...rest } = options;
                  setOptions(value === undefined ? rest : { ...rest, [option.id]: value });
                }}
              />
            ))}
          </div>
        ) : (
          <Field label="Options" optional hint="One per line, as option=value">
            {(wiring) => (
              <TextArea
                wiring={wiring}
                rows={2}
                spellCheck={false}
                className="min-h-14! font-mono text-xs!"
                value={free}
                onChange={(e) => setFree(e.target.value)}
              />
            )}
          </Field>
        )}
        {candidates.length > 0 && (
          <Checks
            legend="Helpers it may hand work to"
            options={candidates.map((p) => ({ id: p.id, label: p.name }))}
            chosen={helpers}
            onChange={(id, on) => setHelpers(flip(helpers, id, on))}
          />
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Time limit in minutes">
            {(wiring) => (
              <TextInput
                wiring={wiring}
                type="number"
                required
                min={1}
                max={1440}
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
              />
            )}
          </Field>
        </div>
      </More>
    </FormDialog>
  );
}

function OptionField({
  option,
  value,
  onChange,
}: {
  option: CodingToolOption;
  value: string | boolean | undefined;
  onChange: (value: string | boolean | undefined) => void;
}) {
  if (option.values === null)
    return (
      <div className="self-end pb-2">
        <Toggle
          label={option.label}
          checked={value === true}
          onChange={(on) => onChange(on || undefined)}
        />
      </div>
    );
  // One set through the API may be a value this list does not know.
  const values = [
    ...option.values,
    ...(typeof value === "string" && !option.values.includes(value) ? [value] : []),
  ];
  return (
    <Field label={option.label}>
      {({ id }) => (
        <Select
          id={id}
          value={typeof value === "string" ? value : SELF}
          onChange={(next) => onChange(next || undefined)}
          options={[
            { value: SELF, label: "The model's default" },
            ...values.map((v) => ({ value: v, label: v })),
          ]}
        />
      )}
    </Field>
  );
}
