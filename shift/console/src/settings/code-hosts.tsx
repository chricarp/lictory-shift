import type { hostInput } from "@lictory/shift-contracts/hosts";
import { useQuery } from "@tanstack/react-query";
import { Ellipsis, FolderGit2, Pencil, Plus, PlugZap, Trash2 } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import { queries, refreshSettings } from "../lib/queries.ts";
import { useNewOnArrival } from "../shell/arrival.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, Panel, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { CopyText, Row, Rows } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Empty } from "../ui/states.tsx";
import { act, toast } from "../ui/toast.tsx";
import { openForm } from "./open-form.ts";
import { SettingsActions } from "./settings.tsx";

type Host = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.connections>["queryFn"]>>
>[number];
type HostInput = (typeof hostInput)["_input"];

export default function CodeHosts() {
  const query = useQuery(queries.connections());
  const [editing, setEditing] = useState<Host | "new" | null>(null);
  const [removing, setRemoving] = useState<Host | null>(null);
  useNewOnArrival(() => setEditing("new"));
  const add = (
    <Button onClick={() => setEditing("new")}>
      <Plus aria-hidden />
      Connect
    </Button>
  );
  const test = (host: Host) =>
    act(async () => {
      try {
        const { count } = await read(api.connections[":id"].test.$post({ param: { id: host.id } }));
        toast(`${host.name} works and sees ${plural(count, "repository", "repositories")}`);
      } finally {
        await refreshSettings();
      }
    });
  return (
    <>
      {query.data && query.data.length > 0 && <SettingsActions>{add}</SettingsActions>}
      <Panel>
        <Rows
          query={query}
          empty={
            <Empty icon={<FolderGit2 />} title="No code host yet" action={add}>
              Connect GitHub or GitLab to open pull requests and read checks.
            </Empty>
          }
        >
          {(h) => (
            <Row
              key={h.id}
              title={h.name}
              meta={
                <>
                  {h.config.baseUrl.replace(/^https?:\/\//, "")}
                  {h.config.appId ? " · GitHub App" : " · Token"}
                  {h.configured && (h.webhookEnabled ? " · Webhook" : " · Polling")}
                  {h.problem && <span className="block text-destructive">{h.problem}</span>}
                </>
              }
            >
              {!h.configured && <Chip tone="attention">Unfinished</Chip>}
              <Menu
                trigger={
                  <IconButton label={`Actions for ${h.name}`} className="-mr-2">
                    <Ellipsis aria-hidden />
                  </IconButton>
                }
              >
                {h.configured && (
                  <>
                    <MenuItem icon={<PlugZap aria-hidden />} onSelect={() => test(h)}>
                      Test
                    </MenuItem>
                    <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(h)}>
                      Edit
                    </MenuItem>
                    <MenuLine />
                  </>
                )}
                <MenuItem danger icon={<Trash2 aria-hidden />} onSelect={() => setRemoving(h)}>
                  Remove
                </MenuItem>
              </Menu>
            </Row>
          )}
        </Rows>
      </Panel>
      {editing && (
        <EditHost host={editing === "new" ? null : editing} onClose={() => setEditing(null)} />
      )}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.name}?`}
        action="Remove"
        run={async () => {
          await read(api.connections[":id"].$delete({ param: { id: removing!.id } }));
          await refreshSettings();
        }}
      >
        {removing?.config.appId
          ? "Shift forgets its key. Delete the app on GitHub too."
          : "Shift forgets its token."}
      </Confirm>
    </>
  );
}

const ways = [
  { value: "create", label: "GitHub, with a new app", note: "GitHub creates the app for you" },
  { value: "app", label: "GitHub, with an existing app" },
  { value: "github", label: "GitHub, with a token" },
  { value: "gitlab", label: "GitLab, with a token" },
] as const;
type Way = (typeof ways)[number]["value"];
const home = (way: Way) => (way === "gitlab" ? "https://gitlab.com" : "https://github.com");

function EditHost({ host, onClose }: { host: Host | null; onClose: () => void }) {
  const [way, setWay] = useState<Way>(
    host ? (host.kind === "gitlab" ? "gitlab" : host.config.appId ? "app" : "github") : "create",
  );
  const [name, setName] = useState(host?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(host?.config.baseUrl ?? home("create"));
  const [owner, setOwner] = useState("");
  const [appId, setAppId] = useState(host?.config.appId ?? "");
  const [installationId, setInstallationId] = useState(host?.config.installationId ?? "");
  const [secret, setSecret] = useState("");
  const [webhook, setWebhook] = useState(host?.webhookEnabled ?? false);
  const [webhookSecret, setWebhookSecret] = useState("");
  const run = async () => {
    if (way === "create") {
      const { action, manifest } = await read(
        api.connections.github.manifest.$post({
          json: { name, baseUrl, ...(owner.trim() && { organization: owner.trim() }) },
        }),
      );
      openForm(action, { manifest: JSON.stringify(manifest) });
      return;
    }
    const json: HostInput = {
      name,
      kind: way === "gitlab" ? "gitlab" : "github",
      config: {
        baseUrl,
        ...(way === "app" && { appId: appId.trim(), installationId: installationId.trim() }),
      },
      ...(secret && { secret }),
      // Left out, the stored one stays. Null returns to polling.
      ...(!webhook ? { webhookSecret: null } : webhookSecret && { webhookSecret }),
    };
    await read(
      host
        ? api.connections[":id"].$put({ param: { id: host.id }, json })
        : api.connections.$post({ json }),
    );
    await refreshSettings();
    onClose();
  };
  return (
    <FormDialog
      title={host ? `Edit ${host.name}` : "Connect a code host"}
      action={way === "create" ? "Continue on GitHub" : host ? "Save" : "Connect"}
      width="max-w-lg"
      onClose={onClose}
      run={run}
    >
      {!host && (
        <Field label="Host">
          {({ id }) => (
            <Select
              id={id}
              value={way}
              onChange={(next) => {
                if (baseUrl === home(way)) setBaseUrl(home(next));
                setWay(next);
              }}
              options={ways}
            />
          )}
        </Field>
      )}
      <Field label="Name">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            autoFocus
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Field label="Address">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            required
            type="url"
            spellCheck={false}
            // Another host or app is another connection.
            readOnly={host !== null}
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        )}
      </Field>
      {way === "create" && (
        <Field label="GitHub organization" optional hint="Empty: your own account">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              spellCheck={false}
              autoCapitalize="off"
              pattern="[A-Za-z0-9\-]+"
              maxLength={100}
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
            />
          )}
        </Field>
      )}
      {way === "app" && (
        <div className="grid grid-cols-2 gap-4">
          <Field label="App ID">
            {(wiring) => (
              <TextInput
                wiring={wiring}
                required
                inputMode="numeric"
                pattern="[1-9][0-9]*"
                readOnly={host !== null}
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
              />
            )}
          </Field>
          <Field label="Installation ID">
            {(wiring) => (
              <TextInput
                wiring={wiring}
                required
                inputMode="numeric"
                pattern="[1-9][0-9]*"
                value={installationId}
                onChange={(e) => setInstallationId(e.target.value)}
              />
            )}
          </Field>
        </div>
      )}
      {way !== "create" && (
        <>
          {way === "app" ? (
            <Field label="Private key">
              {(wiring) => (
                <TextArea
                  wiring={wiring}
                  required={!host}
                  rows={3}
                  spellCheck={false}
                  autoComplete="off"
                  className="font-mono text-xs!"
                  placeholder={host ? "Stored" : "-----BEGIN RSA PRIVATE KEY-----"}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
              )}
            </Field>
          ) : (
            <Field label="Token">
              {(wiring) => (
                <TextInput
                  wiring={wiring}
                  required={!host}
                  type="password"
                  autoComplete="off"
                  placeholder={host ? "Stored" : ""}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
              )}
            </Field>
          )}
          <Toggle
            label="Webhook"
            hint="Off: Shift asks the host every so often."
            checked={webhook}
            onChange={setWebhook}
          />
          {webhook && (
            <>
              <Field label="Webhook secret">
                {(wiring) => (
                  <TextInput
                    wiring={wiring}
                    required={!host?.webhookEnabled}
                    type="password"
                    autoComplete="off"
                    minLength={16}
                    maxLength={500}
                    placeholder={host?.webhookEnabled ? "Stored" : ""}
                    value={webhookSecret}
                    onChange={(e) => setWebhookSecret(e.target.value)}
                  />
                )}
              </Field>
              {host ? (
                <div>
                  <p className="mb-1.5 text-xs font-medium">Webhook address</p>
                  <CopyText text={host.webhookUrl} label="Copy webhook address" />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Its address shows under Edit once connected.
                </p>
              )}
            </>
          )}
        </>
      )}
    </FormDialog>
  );
}
