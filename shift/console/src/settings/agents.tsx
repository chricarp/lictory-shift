import {
  harnesses,
  offeredHarnesses,
  harnessOptions,
  runtimeModes,
  type Harness,
  type HarnessOption,
  type RuntimeMode,
} from "@lictory/shift-contracts/profiles";
import { useQuery } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Bot, Ellipsis, Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { runtimeModeLabel } from "../lib/labels.ts";
import { queries, refreshSettings } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { useNewOnArrival } from "../shell/arrival.ts";
import { Segmented } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Checks, Field, flip, lines, Panel, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { Row, Rows } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Empty } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { optionsOf, optionsText } from "./model-form.ts";
import { SettingsActions } from "./settings.tsx";

type Profile = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.profiles>["queryFn"]>>
>[number];
type Connection = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.models>["queryFn"]>>
>[number];

export default function Agents() {
  const { can } = useMe();
  const [archived, setArchived] = useState(false);
  const query = useQuery(queries.profiles(archived));
  const { data: connections } = useQuery(queries.models());
  const [editing, setEditing] = useState<Profile | "new" | null>(null);
  useNewOnArrival(() => setEditing("new"));
  // Without the right to shared profiles, only one on a connection of one's own can be made.
  const may = can("manageProfiles") || connections?.some((c) => c.owner && c.settings);
  const add = may && (
    <Button onClick={() => setEditing("new")}>
      <Plus aria-hidden />
      New agent
    </Button>
  );
  const take = (p: Profile, step: "archive" | "restore") =>
    act(
      async () => {
        await read(api.profiles[":id"].steps.$post({ param: { id: p.id }, json: { step } }));
        await refreshSettings();
      },
      step === "archive" ? `${p.name} is archived` : `${p.name} is back`,
    );
  return (
    <>
      <SettingsActions>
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
      </SettingsActions>
      <Panel>
        <Rows
          query={query}
          empty={
            archived ? (
              "Nothing is archived."
            ) : (
              <Empty icon={<Bot />} title="No agents yet" action={add || undefined}>
                A coding agent, its model and how it works.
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
                    harnesses[p.harness].label,
                    p.model,
                    p.connection?.name,
                    runtimeModeLabel[p.runtimeMode],
                    p.owner && `Only ${p.owner.name}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  {p.problem && !p.archived && (
                    <span className="block text-destructive">{p.problem}</span>
                  )}
                </>
              }
            >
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
        <EditProfile
          profile={editing === "new" ? null : editing}
          connections={connections}
          shared={can("manageProfiles")}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

const agents = offeredHarnesses.map((value) => ({ value, label: harnesses[value].label }));
const modes = runtimeModes.map((value) => ({
  value,
  label: runtimeModeLabel[value],
  note: {
    "full-access": "Its container is the limit",
    "auto-accept-edits": "Asks a person before commands. Guides the agent, is no limit",
  }[value],
}));
/** Whether this agent can work through this connection. The API decides again. */
const fits = (harness: Harness, { settings }: Connection) =>
  settings !== null &&
  (settings.harness
    ? settings.harness === harness
    : settings.wires.some((w) => (harnesses[harness].wires as readonly string[]).includes(w)));
const SELF = "";

function EditProfile({
  profile,
  connections,
  shared,
  onClose,
}: {
  profile: Profile | null;
  connections: readonly Connection[];
  shared: boolean;
  onClose: () => void;
}) {
  const { can } = useMe();
  const { data: fleet } = useQuery({ ...queries.fleet(), enabled: can("readFleet") });
  const usable = (harness: Harness) =>
    connections.filter(
      (c) =>
        fits(harness, c) &&
        (c.owner ? !profile || profile.owner !== null : shared && !profile?.owner),
    );
  const first = agents.find((a) => usable(a.value).length)?.value ?? "claude";
  const [name, setName] = useState(profile?.name ?? harnesses[first].label);
  const [harness, setHarness] = useState<Harness>(profile?.harness ?? first);
  const [connectionId, setConnectionId] = useState(
    profile ? profile.connectionId : (usable(first)[0]?.id ?? null),
  );
  const choices = usable(harness);
  const connection = choices.find((c) => c.id === connectionId) ?? null;
  const models = connection?.settings?.models ?? [];
  const [model, setModel] = useState(profile ? profile.model : (models[0]?.id ?? null));
  const { data: profiles } = useQuery(queries.profiles(false));
  const [helpers, setHelpers] = useState<readonly string[]>(profile?.helpers ?? []);
  const [options, setOptions] = useState<Record<string, string | boolean>>(profile?.options ?? {});
  const [free, setFree] = useState(optionsText(profile?.options ?? {}));
  const [mode, setMode] = useState<RuntimeMode>(profile?.runtimeMode ?? "full-access");
  const [command, setCommand] = useState(profile?.command?.join("\n") ?? "");
  const [poolId, setPoolId] = useState(profile?.poolId ?? null);
  const [minutes, setMinutes] = useState(String(profile?.maxMinutes ?? 120));
  const known = harnessOptions[harness];
  // One person's own profile helps only their own.
  const candidates = (profiles ?? []).filter(
    (p) => p.id !== profile?.id && (!p.owner || p.owner.id === connection?.owner?.id),
  );
  const connect = (next: Connection | null) => {
    setConnectionId(next?.id ?? null);
    const offered = next?.settings?.models ?? [];
    if (!offered.some((m) => m.id === model)) setModel(offered[0]?.id ?? null);
  };
  const chooseAgent = (next: Harness) => {
    if (name === harnesses[harness].label) setName(harnesses[next].label);
    setHarness(next);
    setOptions({});
    setFree("");
    const others = usable(next);
    if (!others.some((c) => c.id === connectionId)) connect(others[0] ?? null);
  };
  return (
    <FormDialog
      title={profile ? `Edit ${profile.name}` : "New agent"}
      action={profile ? "Save" : "Create"}
      width="max-w-xl"
      onClose={onClose}
      run={async () => {
        const json = {
          name,
          harness,
          connectionId: connection?.id ?? null,
          model: model?.trim() || null,
          helpers: helpers.filter((h) => candidates.some((c) => c.id === h)),
          options: known ? options : optionsOf(free),
          runtimeMode: mode,
          command: harness === "acp" ? lines(command) : null,
          poolId,
          maxMinutes: Number(minutes),
        };
        await read(
          profile
            ? api.profiles[":id"].$put({ param: { id: profile.id }, json })
            : api.profiles.$post({ json }),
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
        <Field label="Coding agent">
          {({ id }) => (
            <Select
              id={id}
              value={harness}
              onChange={chooseAgent}
              options={
                agents.some((a) => a.value === harness)
                  ? agents
                  : [...agents, { value: harness, label: harnesses[harness].label }]
              }
            />
          )}
        </Field>
        <Field label="Models from">
          {({ id }) => (
            <Select
              id={id}
              value={connection?.id ?? SELF}
              onChange={(next) => connect(choices.find((c) => c.id === next) ?? null)}
              options={[
                ...choices.map((c) => ({
                  value: c.id,
                  label: c.name,
                  ...(c.owner && { note: "Only for your own work" }),
                })),
                ...(shared && !profile?.owner
                  ? [
                      {
                        value: SELF,
                        label: "The machine",
                        note: "The agent signs in there by itself",
                      },
                    ]
                  : []),
              ]}
            />
          )}
        </Field>
      </div>
      {harness === "acp" && (
        <Field label="Command" hint="One part per line">
          {(wiring) => (
            <TextArea
              wiring={wiring}
              required
              rows={2}
              spellCheck={false}
              className="font-mono text-xs!"
              placeholder={"my-agent\n--acp"}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
            />
          )}
        </Field>
      )}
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
      <Field label="Works">
        {({ id }) => <Select id={id} value={mode} onChange={setMode} options={modes} />}
      </Field>
      {candidates.length > 0 && (
        <Checks
          legend="Helpers it may hand work to"
          options={candidates.map((p) => ({ id: p.id, label: p.name }))}
          chosen={helpers}
          onChange={(id, on) => setHelpers(flip(helpers, id, on))}
        />
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {fleet && (fleet.pools.length > 1 || poolId) && (
          <Field label="Runs in">
            {({ id }) => (
              <Select
                id={id}
                value={poolId ?? SELF}
                onChange={(next) => setPoolId(next || null)}
                options={[
                  { value: SELF, label: "The default pool" },
                  ...fleet.pools
                    .filter((p) => !p.isDefault || p.id === poolId)
                    .map((p) => ({ value: p.id, label: p.name })),
                ]}
              />
            )}
          </Field>
        )}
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
    </FormDialog>
  );
}

function OptionField({
  option,
  value,
  onChange,
}: {
  option: HarnessOption;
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
