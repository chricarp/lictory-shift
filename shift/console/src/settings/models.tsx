import {
  harnesses,
  harnessIds,
  providerFacts,
  type ConnectionTest,
  type Harness,
  type ModelEntry,
  type ModelProvider,
  type ModelWire,
} from "@lictory/shift-contracts/profiles";
import { useQuery } from "@tanstack/react-query";
import {
  CircleAlert,
  CircleCheck,
  Cpu,
  Ellipsis,
  Pencil,
  Plus,
  PlugZap,
  Power,
  Search,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { api, Failure, read } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import { wireLabel } from "../lib/labels.ts";
import { queries, refreshSettings } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { useNewOnArrival } from "../shell/arrival.ts";
import { Chip, Tooltip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog, DialogActions } from "../ui/dialog.tsx";
import {
  Checks,
  Field,
  flip,
  Panel,
  TextArea,
  TextInput,
  Toggle,
  type Wiring,
} from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Row, Rows } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Empty } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { draftOf, entryOf, halfPriced, type ModelDraft } from "./model-form.ts";
import { SettingsActions } from "./settings.tsx";

type Connection = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.models>["queryFn"]>>
>[number];

export default function Models() {
  const query = useQuery(queries.models());
  const [editing, setEditing] = useState<Connection | "new" | null>(null);
  const [testing, setTesting] = useState<Connection | null>(null);
  useNewOnArrival(() => setEditing("new"));
  const [removing, setRemoving] = useState<Connection | null>(null);
  const add = (
    <Button onClick={() => setEditing("new")}>
      <Plus aria-hidden />
      Connect
    </Button>
  );
  const turn = (c: Connection, step: "enable" | "disable") =>
    act(async () => {
      await read(
        api["model-connections"][":id"].steps.$post({ param: { id: c.id }, json: { step } }),
      );
      await refreshSettings();
    });
  return (
    <>
      {query.data && query.data.length > 0 && <SettingsActions>{add}</SettingsActions>}
      <Panel>
        <Rows
          query={query}
          empty={
            <Empty icon={<Cpu />} title="No models yet" action={add}>
              Connect a provider or a server of your own.
            </Empty>
          }
        >
          {(c) => {
            const has = (step: Connection["steps"][number]) => c.steps.includes(step);
            const unpriced = c.settings?.models.filter((m) => !m.price).length ?? 0;
            return (
              <Row
                key={c.id}
                title={c.name}
                faded={!c.enabled}
                meta={
                  c.settings ? (
                    <>
                      {c.settings.harness
                        ? `${harnesses[c.settings.harness].label} sign-in`
                        : `${providerFacts[c.settings.provider].label} · ${plural(c.settings.models.length, "model")}`}
                      {c.owner && " · Only you"}
                      {unpriced > 0 && ` · ${unpriced} without a price`}
                    </>
                  ) : (
                    `Belongs to ${c.owner?.name ?? "a former member"}`
                  )
                }
              >
                {readable(c) && (
                  <Tooltip label={readableNote}>
                    <button aria-description={readableNote} type="button" className="rounded-sm">
                      <Chip tone="attention">Readable by jobs</Chip>
                    </button>
                  </Tooltip>
                )}
                {!c.enabled && <Chip>Off</Chip>}
                {c.steps.length > 0 && (
                  <Menu
                    trigger={
                      <IconButton label={`Actions for ${c.name}`} className="-mr-2">
                        <Ellipsis aria-hidden />
                      </IconButton>
                    }
                  >
                    {has("test") && (
                      <MenuItem icon={<PlugZap aria-hidden />} onSelect={() => setTesting(c)}>
                        Test
                      </MenuItem>
                    )}
                    {has("update") && (
                      <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(c)}>
                        Edit
                      </MenuItem>
                    )}
                    {has("enable") && (
                      <MenuItem icon={<Power aria-hidden />} onSelect={() => turn(c, "enable")}>
                        Turn on
                      </MenuItem>
                    )}
                    {has("disable") && (
                      <MenuItem icon={<Power aria-hidden />} onSelect={() => turn(c, "disable")}>
                        Turn off
                      </MenuItem>
                    )}
                    {has("remove") && (
                      <>
                        <MenuLine />
                        <MenuItem
                          danger
                          icon={<Trash2 aria-hidden />}
                          onSelect={() => setRemoving(c)}
                        >
                          Remove
                        </MenuItem>
                      </>
                    )}
                  </Menu>
                )}
              </Row>
            );
          }}
        </Rows>
      </Panel>
      {editing && (
        <EditConnection
          connection={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onMade={(made) => {
            setEditing(null);
            if (made.steps.includes("test")) setTesting(made);
          }}
        />
      )}
      {testing && <TestDialog connection={testing} onClose={() => setTesting(null)} />}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.name}?`}
        action="Remove"
        run={async () => {
          await read(api["model-connections"][":id"].$delete({ param: { id: removing!.id } }));
          await refreshSettings();
        }}
      >
        Shift forgets its credential.
      </Confirm>
    </>
  );
}

/** A sign-in goes into the job itself, unlike a provider's key, which stays at the hub. */
const readable = (c: Connection) => Boolean(c.settings?.harness) && c.owner === null;
const readableNote = "Every job that uses it can read this sign-in";

const providers = (Object.keys(providerFacts) as ModelProvider[]).map((value) => ({
  value,
  label: providerFacts[value].label,
  ...(value === "harness-login" && { note: "A subscription or key the agent signs in with" }),
}));
const signIns = harnessIds
  .filter((h) => harnesses[h].signIn)
  .map((value) => ({ value, label: harnesses[value].label }));

function EditConnection({
  connection,
  onClose,
  onMade,
}: {
  connection: Connection | null;
  onClose: () => void;
  onMade: (made: Connection) => void;
}) {
  const { can } = useMe();
  const shares = can("manageConnections");
  const stored = connection?.settings;
  const [provider, setProvider] = useState<ModelProvider>(stored?.provider ?? "anthropic");
  const facts = providerFacts[provider];
  const [name, setName] = useState(connection?.name ?? facts.label);
  const [harness, setHarness] = useState<Harness>(stored?.harness ?? "claude");
  const [own, setOwn] = useState(connection ? connection.owner !== null : !shares);
  const [baseUrl, setBaseUrl] = useState(stored?.baseUrl ?? "");
  const [wires, setWires] = useState<readonly ModelWire[]>(stored?.wires ?? ["openai-chat"]);
  const [secret, setSecret] = useState("");
  const [models, setModels] = useState<readonly ModelDraft[]>(stored?.models.map(draftOf) ?? []);
  const signIn = provider === "harness-login" ? harnesses[harness].signIn : null;
  // A subscription belongs to one person, whoever adds it.
  const mustOwn = !shares || signIn?.shared === false;
  const secretKept = Boolean(stored?.hasSecret) && baseUrl.trim() === (stored?.baseUrl ?? "");
  const where = {
    provider,
    credentialKind:
      connection?.credentialKind ??
      (mustOwn || own ? "person" : provider === "self-hosted" ? "private" : "workload"),
    harness: signIn ? harness : null,
    wires: provider === "self-hosted" || connection ? [...wires] : [],
    baseUrl: baseUrl.trim() || null,
    ...(secret.trim() && { secret: secret.trim() }),
  } as const;
  const choose = (next: ModelProvider) => {
    if (name === facts.label) setName(providerFacts[next].label);
    setProvider(next);
    setModels([]);
  };
  const discover = async (): Promise<readonly ModelEntry[]> => {
    const { models: found } = await read(
      connection && secretKept && !secret.trim()
        ? api["model-connections"][":id"].models.$get({ param: { id: connection.id } })
        : api["model-connections"].discover.$post({ json: where }),
    );
    return found;
  };
  const secretField = (wiring: Wiring) => {
    const props = {
      wiring,
      required: facts.secret === "required" && !secretKept,
      autoComplete: "off",
      placeholder: secretKept ? "Stored" : "",
      value: secret,
    };
    return provider === "vertex" ? (
      <TextArea
        {...props}
        rows={3}
        spellCheck={false}
        className="font-mono text-xs!"
        onChange={(e) => setSecret(e.target.value)}
      />
    ) : (
      <TextInput {...props} type="password" onChange={(e) => setSecret(e.target.value)} />
    );
  };
  return (
    <FormDialog
      title={connection ? `Edit ${connection.name}` : "Connect models"}
      action={connection ? "Save" : "Connect"}
      width="max-w-xl"
      onClose={onClose}
      run={async () => {
        const half = models.find(halfPriced);
        if (half) throw new Failure("invalid", `Enter the input and output price of ${half.id}.`);
        const json = { ...where, name, models: models.map(entryOf) };
        const made = await read(
          connection
            ? api["model-connections"][":id"].$put({ param: { id: connection.id }, json })
            : api["model-connections"].$post({ json }),
        );
        await refreshSettings();
        if (connection) onClose();
        else onMade(made);
      }}
    >
      {!connection && (
        <Field label="Provider">
          {({ id }) => <Select id={id} value={provider} onChange={choose} options={providers} />}
        </Field>
      )}
      {signIn && !connection && (
        <Field label="Agent">
          {({ id }) => <Select id={id} value={harness} onChange={setHarness} options={signIns} />}
        </Field>
      )}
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
      {provider !== "harness-login" && (
        <Field
          label="Address"
          optional={facts.baseUrl !== null}
          error={
            stored?.hasSecret && !secretKept && !secret
              ? "Another address needs the credential again."
              : null
          }
        >
          {(wiring) => (
            <TextInput
              wiring={wiring}
              type="url"
              required={facts.baseUrl === null}
              spellCheck={false}
              maxLength={500}
              placeholder={facts.baseUrl ?? facts.baseUrlHint ?? ""}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          )}
        </Field>
      )}
      {provider === "self-hosted" && (
        <Checks
          legend="Protocols it speaks"
          options={facts.wires.map((w) => ({ id: w, label: wireLabel[w] }))}
          chosen={wires}
          onChange={(id, on) => setWires(flip(wires, id, on))}
        />
      )}
      <Field
        label={signIn ? `${harnesses[harness].label} token` : facts.secretHint}
        optional={facts.secret === "optional"}
        hint={
          signIn ? (
            <>
              The agent reads it as <code className="font-mono">{signIn.variable}</code>
            </>
          ) : undefined
        }
      >
        {secretField}
      </Field>
      {!connection && (
        <Toggle
          label="Only for my own work"
          hint={
            mustOwn && shares
              ? "This sign-in belongs to one person."
              : "Colleagues, schedules and issues cannot use it."
          }
          checked={mustOwn || own}
          disabled={mustOwn}
          onChange={setOwn}
        />
      )}
      {signIn && (connection ? readable(connection) : !mustOwn && !own) && (
        <p className="flex gap-2 text-xs leading-4 text-warning">
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
          Every job that uses it can read this token, and so can anyone who starts one.
        </p>
      )}
      {!signIn && <ModelList models={models} onChange={setModels} discover={discover} />}
    </FormDialog>
  );
}

const priceFields = [
  ["input", "Input"],
  ["cached", "Cached"],
  ["output", "Output"],
] as const;
/** The models of a connection, chosen from what the provider offers or typed, with their prices. */
function ModelList({
  models,
  onChange,
  discover,
}: {
  models: readonly ModelDraft[];
  onChange: (models: readonly ModelDraft[]) => void;
  discover: () => Promise<readonly ModelEntry[]>;
}) {
  const heading = useId();
  const [offered, setOffered] = useState<readonly ModelEntry[] | null>(null);
  const [term, setTerm] = useState("");
  const typed = term.trim();
  const chosen = new Set(models.map((m) => m.id));
  const matching = (offered ?? []).filter((m) =>
    `${m.id} ${m.label ?? ""}`.toLowerCase().includes(typed.toLowerCase()),
  );
  const add = (entry: ModelEntry) => {
    if (!chosen.has(entry.id)) onChange([...models, draftOf(entry)]);
  };
  const remove = (id: string) => onChange(models.filter((m) => m.id !== id));
  const change = (id: string, patch: Partial<ModelDraft>) =>
    onChange(models.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  const addTyped = () => {
    if (!typed) return;
    add(offered?.find((m) => m.id === typed) ?? { id: typed });
    setTerm("");
  };
  return (
    <section aria-labelledby={heading}>
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <h3 id={heading} className="text-xs font-medium">
          Models
        </h3>
        <Button
          size="sm"
          onClick={() =>
            act(async () => {
              const found = await discover();
              if (!found.length)
                throw new Failure("invalid", "This provider lists no models. Type their names.");
              setOffered(found);
            })
          }
        >
          <Search aria-hidden />
          Find models
        </Button>
      </div>
      <div className="overflow-hidden rounded-lg shadow-edge">
        {models.length > 0 && (
          <div className="overflow-x-auto border-b">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-muted-foreground">
                  <th scope="col" className="px-3 pt-2 pb-1 text-left font-normal">
                    $ per million tokens
                  </th>
                  {priceFields.map(([key, label]) => (
                    <th key={key} scope="col" className="w-17 px-1 pt-2 pb-1 text-left font-normal">
                      {label}
                    </th>
                  ))}
                  <th className="w-9">
                    <span className="sr-only">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {models.map((m) => (
                  <tr key={m.id}>
                    <th scope="row" className="max-w-0 px-3 py-1 text-left font-normal">
                      <span className="block truncate font-mono" title={m.id}>
                        {m.id}
                      </span>
                    </th>
                    {priceFields.map(([key, label]) => (
                      <td key={key} className="px-1 py-1">
                        <input
                          aria-label={`${label} price of ${m.id}`}
                          inputMode="decimal"
                          pattern="[0-9]*[.]?[0-9]*"
                          title="A number, such as 2.50"
                          placeholder={key === "cached" ? "" : "?"}
                          className="field h-7 px-1.5! text-xs! tabular-nums touch:h-9"
                          value={m[key]}
                          onChange={(e) =>
                            change(m.id, { [key]: e.target.value.trim().replace(",", ".") })
                          }
                        />
                      </td>
                    ))}
                    <td className="pr-1">
                      <IconButton label={`Remove ${m.id}`} onClick={() => remove(m.id)}>
                        <X aria-hidden />
                      </IconButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex items-center gap-2 p-2">
          <input
            aria-label={offered ? "Search or add a model" : "Add a model"}
            placeholder={offered ? "Search or add a model" : "Add a model by name"}
            className="field h-8 font-mono text-xs!"
            spellCheck={false}
            autoCapitalize="off"
            maxLength={200}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              addTyped();
            }}
          />
          <Button size="sm" disabled={!typed || chosen.has(typed)} onClick={addTyped}>
            Add
          </Button>
        </div>
        {offered && (
          <div
            role="group"
            aria-label="Models the provider offers"
            className="max-h-52 overflow-y-auto border-t"
          >
            {matching.slice(0, 200).map((m) => (
              <label
                key={m.id}
                className="flex min-h-8 items-center gap-2.5 px-3 hover:bg-muted touch:min-h-10"
              >
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-(--ink)"
                  checked={chosen.has(m.id)}
                  onChange={(e) => (e.target.checked ? add(m) : remove(m.id))}
                />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{m.id}</span>
                {m.label && m.label !== m.id && (
                  <span className="max-w-40 truncate text-xs text-muted-foreground max-sm:hidden">
                    {m.label}
                  </span>
                )}
              </label>
            ))}
            {!matching.length && (
              <p className="px-3 py-2.5 text-muted-foreground">The provider lists none like it.</p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

const NONE = "";
/** Asks the provider now. A model answers one word per protocol, which it bills. */
function TestDialog({ connection, onClose }: { connection: Connection; onClose: () => void }) {
  const models = connection.settings?.models ?? [];
  const [model, setModel] = useState(models[0]?.id ?? NONE);
  const [result, setResult] = useState<ConnectionTest | null>(null);
  return (
    <Dialog open onClose={onClose} title={`Test ${connection.name}`} width="max-w-md">
      <div className="space-y-4">
        <Field
          label="Model"
          hint={model ? "Asks for one word per protocol. The provider may bill it." : null}
        >
          {({ id, describedBy }) => (
            <Select
              id={id}
              {...(describedBy && { describedBy })}
              value={model}
              onChange={(next) => {
                setModel(next);
                setResult(null);
              }}
              options={[
                ...models.map((m) => ({ value: m.id, label: m.id })),
                { value: NONE, label: "None, only ask for the list" },
              ]}
            />
          )}
        </Field>
        <div role="status">
          {result && (
            <ul className="space-y-2">
              {result.checks.map((c) => (
                <TestLine key={c.name} ok={c.ok} ms={c.ms} name={checkName(c.name)}>
                  {c.detail}
                </TestLine>
              ))}
            </ul>
          )}
        </div>
        <DialogActions>
          <Button onClick={onClose}>{result?.ok ? "Done" : "Close"}</Button>
          <Button
            variant={result?.ok ? "secondary" : "primary"}
            onClick={() =>
              act(async () => {
                setResult(null);
                setResult(
                  await read(
                    api["model-connections"][":id"].test.$post({
                      param: { id: connection.id },
                      json: { model: model || null },
                    }),
                  ),
                );
              })
            }
          >
            {result ? "Test again" : "Test"}
          </Button>
        </DialogActions>
      </div>
    </Dialog>
  );
}
const checkName = (name: string) => (name in wireLabel ? wireLabel[name as ModelWire] : name);
const TestLine = ({
  ok,
  name,
  ms,
  children,
}: {
  ok: boolean;
  name: string;
  ms: number;
  children: ReactNode;
}) => {
  const Icon = ok ? CircleCheck : CircleAlert;
  return (
    <li className="flex gap-2.5">
      <Icon
        className={`mt-0.5 size-4 shrink-0 ${ok ? "text-success" : "text-destructive"}`}
        aria-label={ok ? "Works" : "Failed"}
      />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{name}</p>
        <p className="text-xs break-words text-muted-foreground">{children}</p>
      </div>
      <span className="text-xs text-muted-foreground tabular-nums">
        {ms.toLocaleString("en")} ms
      </span>
    </li>
  );
};
