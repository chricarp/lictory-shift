import {
  codingTools,
  pastGateway,
  providerFacts,
  type ModelConnectionInput,
  type ModelEntry,
  type ModelProvider,
  type ModelWire,
} from "@lictory/shift-contracts/profiles";
import { priceList, priceOf } from "@lictory/shift-contracts/prices";
import { useQuery } from "@tanstack/react-query";
import {
  Cpu,
  Ellipsis,
  KeyRound,
  LogOut,
  Pencil,
  Plus,
  PlugZap,
  Power,
  Search,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { useId, useState } from "react";
import {
  lacks,
  SignInDialog,
  SignOut,
  usePlans,
  whereSignedIn,
  works,
} from "../fleet/sign-ins.tsx";
import { api, Failure, read } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import { wireLabel } from "../lib/labels.ts";
import { queries, refreshSettings } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Chip, Time, Tooltip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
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
import { Empty, Problem } from "../ui/states.tsx";
import { act, toast } from "../ui/toast.tsx";
import {
  draftOf,
  entryOf,
  freeName,
  halfPriced,
  listed,
  useCredential,
  type ModelDraft,
} from "./model-form.ts";
import { nameOf, Providers, worksIn, type Choice } from "./providers.tsx";

export type Connection = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.models>["queryFn"]>>
>[number];

export default function Models() {
  const query = useQuery(queries.models());
  const { data: plans } = usePlans();
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [editing, setEditing] = useState<Connection | "new" | null>(null);
  const [removing, setRemoving] = useState<Connection | null>(null);
  const add = (
    <Button size="sm" onClick={() => setEditing("new")}>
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
  const check = (c: Connection) =>
    act(async () => {
      const { problem } = await read(
        api["model-connections"][":id"].test.$post({ param: { id: c.id } }),
      );
      await refreshSettings();
      if (!problem) toast(`${c.name} works`);
    });
  return (
    <>
      <Panel title="Model connections" action={query.data && query.data.length > 0 && add}>
        <Rows
          query={query}
          empty={
            <Empty icon={<Cpu />} title="No models yet" action={add}>
              Connect a plan, a provider or a server of your own.
            </Empty>
          }
        >
          {(c) => {
            const has = (step: Connection["steps"][number]) => c.steps.includes(step);
            const plan = plans?.find((p) => p.id === c.id);
            const lost =
              plan?.yours &&
              c.enabled &&
              (!plan.machines.some(works) ||
                plan.machines.some((m) => m.state !== "none" && lacks(m)));
            const unpriced =
              c.settings?.models.filter((m) => !priceOf(c.settings!, m.id)).length ?? 0;
            return (
              <Row
                key={c.id}
                title={c.name}
                faded={!c.enabled}
                meta={
                  c.settings ? (
                    <>
                      {c.settings.codingTool
                        ? codingTools[c.settings.codingTool].label
                        : `${providerFacts[c.settings.provider].label} · ${plural(c.settings.models.length, "model")}`}
                      {" · "}
                      {c.settings.provider !== "plan"
                        ? "Every machine"
                        : plan && whereSignedIn(plan)}
                      {c.owner && " · Only you"}
                      {unpriced > 0 && ` · ${unpriced} without a price`}
                      {c.checkedAt && !c.problem && (
                        <>
                          {" · Checked "}
                          <Time at={c.checkedAt} />
                        </>
                      )}
                      {c.problem && <span className="block text-destructive">{c.problem}</span>}
                    </>
                  ) : (
                    `Belongs to ${c.owner?.name ?? "a former member"}`
                  )
                }
              >
                {readable(c) && (
                  <Tooltip label={readableNote}>
                    <button aria-description={readableNote} type="button" className="rounded-sm">
                      <Chip icon={<TriangleAlert aria-hidden />}>Readable by jobs</Chip>
                    </button>
                  </Tooltip>
                )}
                {!c.enabled && <Chip>Off</Chip>}
                {lost && (
                  <Button
                    size="sm"
                    aria-label={`Sign in to ${c.name}`}
                    onClick={() => setSigningIn(c.id)}
                  >
                    Sign in
                  </Button>
                )}
                {c.steps.length > 0 && (
                  <Menu
                    trigger={
                      <IconButton label={`Actions for ${c.name}`} className="-mr-2">
                        <Ellipsis aria-hidden />
                      </IconButton>
                    }
                  >
                    {plan?.yours && c.enabled && !lost && (
                      <MenuItem icon={<KeyRound aria-hidden />} onSelect={() => setSigningIn(c.id)}>
                        Sign in
                      </MenuItem>
                    )}
                    {plan?.machines.some((m) => m.state !== "none" && !m.leaving) && (
                      <MenuItem icon={<LogOut aria-hidden />} onSelect={() => setLeaving(c.id)}>
                        Sign out everywhere
                      </MenuItem>
                    )}
                    {has("test") && (
                      <MenuItem icon={<PlugZap aria-hidden />} onSelect={() => check(c)}>
                        Check now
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
        />
      )}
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
        {removing?.settings?.provider === "plan"
          ? "Every machine signs out of it."
          : "Shift forgets its credential."}
      </Confirm>
      {signingIn && <SignInDialog planId={signingIn} onClose={() => setSigningIn(null)} />}
      <SignOut
        plan={plans?.find((p) => p.id === leaving) ?? null}
        machine={null}
        onClose={() => setLeaving(null)}
      />
    </>
  );
}

/** A login goes into the job itself, unlike a provider's key, which stays at the hub. */
const readable = (c: Connection) => Boolean(c.settings?.codingTool) && c.owner === null;
const readableNote = "Every job that uses it can read this login";

/** Connects models, or changes a connection. The hub asks the provider before it answers. */
export function EditConnection({
  connection,
  onClose,
}: {
  connection: Connection | null;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<Choice | null>(connection && connection.settings);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  if (signingIn) return <SignInDialog planId={signingIn} onClose={onClose} />;
  if (!choice) return <Providers onChoose={setChoice} onClose={onClose} />;
  return (
    <ConnectionForm
      connection={connection}
      choice={choice}
      onClose={onClose}
      onBack={() => setChoice(null)}
      onPlan={setSigningIn}
    />
  );
}

function ConnectionForm({
  connection,
  choice,
  onClose,
  onBack,
  onPlan,
}: {
  connection: Connection | null;
  choice: Choice;
  onClose: () => void;
  onBack: () => void;
  /** A new plan is connected. Nobody is signed in to it yet. */
  onPlan: (id: string) => void;
}) {
  const { can } = useMe();
  const shares = can("manageConnections");
  const { data: others = [] } = useQuery(queries.models());
  const stored = connection?.settings;
  const { provider, codingTool } = choice;
  const facts = providerFacts[provider];
  const tool = codingTool && codingTools[codingTool];
  const plan = provider === "plan" ? tool?.plan : null;
  const token = provider === "tool-token" ? tool?.token : null;
  const [name, setName] = useState(connection?.name ?? "");
  const [own, setOwn] = useState(connection ? connection.owner !== null : !shares);
  const [baseUrl, setBaseUrl] = useState(stored?.baseUrl ?? "");
  const [wires, setWires] = useState<readonly ModelWire[]>(stored?.wires ?? []);
  const target = [provider, codingTool, baseUrl.trim()].join(" ");
  const [secret, setSecret] = useCredential(target);
  const [models, setModels] = useState<readonly ModelDraft[]>(stored?.models.map(draftOf) ?? []);
  // A subscription belongs to one person, whoever adds it.
  const mustOwn = !shares || (plan ?? token)?.shared === false;
  const secretKept = Boolean(stored?.hasSecret) && baseUrl.trim() === (stored?.baseUrl ?? "");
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
  const run = async () => {
    const half = models.find(halfPriced);
    if (half) throw new Failure("invalid", `Enter the input and output price of ${half.id}.`);
    const json: ModelConnectionInput = {
      provider,
      credentialKind:
        connection?.credentialKind ??
        (mustOwn || own ? "person" : provider === "self-hosted" ? "private" : "workload"),
      codingTool,
      wires: [...wires],
      baseUrl: baseUrl.trim() || null,
      ...(secret.trim() && { secret: secret.trim() }),
      name: connection
        ? name
        : freeName(
            nameOf(choice),
            others.map((c) => c.name),
          ),
      models: models.map(entryOf),
    };
    const saved = await read(
      connection
        ? api["model-connections"][":id"].$put({ param: { id: connection.id }, json })
        : api["model-connections"].$post({ json }),
    );
    await refreshSettings();
    if (saved.problem) throw new Failure("invalid", saved.problem);
    if (plan && !connection) onPlan(saved.id);
    else onClose();
  };
  return (
    <FormDialog
      title={connection ? `Edit ${connection.name}` : `Connect ${nameOf(choice)}`}
      action={connection ? "Save" : "Connect"}
      width={connection ? "max-w-xl" : "max-w-md"}
      onClose={onClose}
      run={run}
      about={target}
    >
      {connection?.problem && <Problem>{connection.problem}</Problem>}
      {!connection && (
        <p className="flex items-baseline justify-between gap-3 text-muted-foreground">
          <span>For {worksIn(choice)}</span>
          <Button variant="ghost" size="sm" className="-my-1 -mr-2.5 shrink-0" onClick={onBack}>
            Change
          </Button>
        </p>
      )}
      {connection && (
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
      )}
      {!pastGateway(provider) && (connection || facts.baseUrl === null) && (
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
      {provider === "self-hosted" && stored && stored.wires.length > 0 && (
        <Checks
          legend="Protocols it speaks"
          options={facts.wires.map((w) => ({ id: w, label: wireLabel[w] }))}
          chosen={wires}
          onChange={(id, on) => setWires(flip(wires, id, on))}
        />
      )}
      {!plan && (
        <Field
          label={token ? token.label : facts.secretHint}
          optional={facts.secret === "optional"}
          hint={
            token && (
              <>
                The agent reads it as <code className="font-mono">{token.variable}</code>
              </>
            )
          }
        >
          {secretField}
        </Field>
      )}
      {!connection && (
        <Toggle
          label="Only for my own work"
          hint={
            mustOwn && shares
              ? "It belongs to one person."
              : "Colleagues, schedules and issues cannot use it."
          }
          checked={mustOwn || own}
          disabled={mustOwn}
          onChange={setOwn}
        />
      )}
      {plan && (
        <p className="text-xs leading-4 text-muted-foreground">
          {plan.shared
            ? "Its vendor says what it may be used for. "
            : "It is for one person's ordinary use, not for unattended work. "}
          <a
            href={plan.terms}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:text-foreground"
          >
            Terms
          </a>
        </p>
      )}
      {tool && (connection ? readable(connection) : !mustOwn && !own) && (
        <p className="flex gap-2 text-xs leading-4 font-medium">
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
          Every job that uses it can read this login, and so can anyone who starts one.
        </p>
      )}
      {connection && !tool && (
        <ModelList
          provider={provider}
          models={models}
          onChange={setModels}
          discover={() =>
            read(
              api["model-connections"][":id"].models.$get({ param: { id: connection.id } }),
            ).then((r) => r.models)
          }
        />
      )}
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
  provider,
  models,
  onChange,
  discover,
}: {
  provider: ModelProvider;
  models: readonly ModelDraft[];
  onChange: (models: readonly ModelDraft[]) => void;
  discover: () => Promise<readonly ModelEntry[]>;
}) {
  const heading = useId();
  const [offered, setOffered] = useState<readonly ModelEntry[] | null>(null);
  const [term, setTerm] = useState("");
  const typed = term.trim();
  const chosen = new Set(models.map((m) => m.id));
  const listedAny = models.some((m) => listed(provider, m).input);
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
                    {listedAny && `, list prices of ${priceList.date}`}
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
                          placeholder={listed(provider, m)[key] || (key === "cached" ? "" : "?")}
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
