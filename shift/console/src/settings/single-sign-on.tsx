import type { OidcSettings, OrganizationRole, ProjectRole } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { CircleCheck, CircleX, Plus, X } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { organizationRoleLabel, projectRoleLabel } from "../lib/labels.ts";
import { queries, refreshSettings, useProjects } from "../lib/queries.ts";
import { Time } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, lines, Panel, SettingsForm, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { CopyText } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";

type Role = Exclude<OrganizationRole, "owner">;
const roles = (["admin", "operator", "member", "viewer"] as const satisfies readonly Role[]).map(
  (value) => ({
    value,
    label: organizationRoleLabel[value],
  }),
);
const projectRoles = (["maintainer", "developer", "viewer"] as const).map((value) => ({
  value,
  label: projectRoleLabel[value],
}));
const everywhere = "";
type Mapping = OidcSettings["mappings"][number];
type Draft = Omit<OidcSettings, "domains"> & { domains: string; clientSecret: string };
const blank: Draft = {
  issuer: "",
  clientId: "",
  clientSecret: "",
  domains: "",
  defaultRole: "viewer",
  mappings: [],
  enforce: false,
};
const inputOf = ({ clientSecret, domains, ...rest }: Draft) => ({
  ...rest,
  issuer: rest.issuer.trim(),
  clientId: rest.clientId.trim(),
  domains: lines(domains),
  ...(clientSecret && { clientSecret }),
});
type Sso = Awaited<ReturnType<NonNullable<ReturnType<typeof queries.sso>["queryFn"]>>>;

export default function SingleSignOn() {
  const { data, error, refetch } = useQuery(queries.sso());
  const { list: projects } = useProjects();
  const [removing, setRemoving] = useState(false);
  if (!data) return error ? <Failed error={error} retry={refetch} /> : <RowsLoading rows={4} />;
  const { settings } = data;
  const value: Draft = settings
    ? { ...settings, domains: settings.domains.join("\n"), clientSecret: "" }
    : blank;
  return (
    <>
      <SettingsForm
        value={value}
        save={async (draft) => {
          await read(api.sso.$put({ json: inputOf(draft) }));
          await refreshSettings();
        }}
      >
        {(draft, change) => {
          const mapping = (i: number, next: Mapping) =>
            change({ mappings: draft.mappings.map((m, n) => (n === i ? next : m)) });
          return (
            <>
              <Panel title="OpenID Connect provider">
                <div className="space-y-4 p-4">
                  <div>
                    <p className="mb-1.5 text-xs font-medium">Redirect address</p>
                    <CopyText text={data.redirectUri} label="Copy redirect address" />
                  </div>
                  <Field label="Issuer">
                    {(wiring) => (
                      <TextInput
                        wiring={wiring}
                        required
                        type="url"
                        spellCheck={false}
                        placeholder="https://login.example.com"
                        value={draft.issuer}
                        onChange={(e) => change({ issuer: e.target.value })}
                      />
                    )}
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Client ID">
                      {(wiring) => (
                        <TextInput
                          wiring={wiring}
                          required
                          spellCheck={false}
                          maxLength={120}
                          value={draft.clientId}
                          onChange={(e) => change({ clientId: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label="Client secret">
                      {(wiring) => (
                        <TextInput
                          wiring={wiring}
                          type="password"
                          autoComplete="off"
                          required={
                            !settings ||
                            settings.issuer !== draft.issuer ||
                            settings.clientId !== draft.clientId
                          }
                          placeholder={settings ? "Stored" : ""}
                          value={draft.clientSecret}
                          onChange={(e) => change({ clientSecret: e.target.value })}
                        />
                      )}
                    </Field>
                  </div>
                  <Field label="Email domains" hint="One per line">
                    {(wiring) => (
                      <TextArea
                        wiring={wiring}
                        required
                        rows={2}
                        spellCheck={false}
                        placeholder="example.com"
                        value={draft.domains}
                        onChange={(e) => change({ domains: e.target.value })}
                      />
                    )}
                  </Field>
                </div>
              </Panel>
              <Panel title="Access">
                <div className="space-y-4 p-4">
                  <Field label="Role of new members">
                    {({ id }) => (
                      <Select
                        id={id}
                        value={draft.defaultRole}
                        onChange={(defaultRole) => change({ defaultRole })}
                        options={roles}
                      />
                    )}
                  </Field>
                  <fieldset className="space-y-2">
                    <legend className="mb-1.5 text-xs font-medium">Roles from claims</legend>
                    {draft.mappings.map((m, i) => (
                      <div key={i} className="flex flex-wrap items-center gap-2">
                        <TextInput
                          required
                          aria-label="Claim"
                          placeholder="groups"
                          className="w-auto! min-w-28 flex-1"
                          value={m.claim}
                          onChange={(e) => mapping(i, { ...m, claim: e.target.value })}
                        />
                        <TextInput
                          required
                          aria-label="Value"
                          placeholder="engineering"
                          className="w-auto! min-w-28 flex-1"
                          value={m.value}
                          onChange={(e) => mapping(i, { ...m, value: e.target.value })}
                        />
                        <div className="w-36">
                          <Select
                            label="Where"
                            value={"projectId" in m ? m.projectId : everywhere}
                            onChange={(projectId) => {
                              const { claim, value } = m;
                              mapping(
                                i,
                                projectId === everywhere
                                  ? { claim, value, role: "member" }
                                  : { claim, value, projectId, role: "developer" },
                              );
                            }}
                            options={[
                              { value: everywhere, label: "Organization" },
                              ...projects.map((p) => ({ value: p.id, label: p.name })),
                            ]}
                          />
                        </div>
                        <div className="w-32">
                          {"projectId" in m ? (
                            <Select<ProjectRole>
                              label="Role"
                              value={m.role}
                              onChange={(role) => mapping(i, { ...m, role })}
                              options={projectRoles}
                            />
                          ) : (
                            <Select<Role>
                              label="Role"
                              value={m.role}
                              onChange={(role) => mapping(i, { ...m, role })}
                              options={roles}
                            />
                          )}
                        </div>
                        <IconButton
                          label="Remove this mapping"
                          onClick={() =>
                            change({ mappings: draft.mappings.filter((_, n) => n !== i) })
                          }
                        >
                          <X aria-hidden />
                        </IconButton>
                      </div>
                    ))}
                    <Button
                      size="sm"
                      onClick={() =>
                        change({
                          mappings: [...draft.mappings, { claim: "", value: "", role: "member" }],
                        })
                      }
                    >
                      <Plus aria-hidden />
                      Add mapping
                    </Button>
                  </fieldset>
                  <Toggle
                    label="Require single sign-on"
                    hint={
                      data.test?.ok
                        ? "Owners can still sign in with a password."
                        : "Test the sign-in first."
                    }
                    checked={draft.enforce}
                    disabled={!draft.enforce && !data.test?.ok}
                    onChange={(enforce) => change({ enforce })}
                  />
                </div>
              </Panel>
              {settings && (
                <div className="flex justify-end">
                  <Button
                    variant="ghost"
                    className="text-destructive!"
                    onClick={() => setRemoving(true)}
                  >
                    Remove single sign-on
                  </Button>
                </div>
              )}
            </>
          );
        }}
      </SettingsForm>
      {settings && <SignInTest sso={data} />}
      {settings && <Directory scim={data.scim} />}
      <Confirm
        open={removing}
        onClose={() => setRemoving(false)}
        title="Remove single sign-on?"
        action="Remove"
        run={async () => {
          await read(api.sso.$delete());
          await refreshSettings();
        }}
      >
        Everyone who signed in through it is signed out, and needs a password to come back.
      </Confirm>
    </>
  );
}

/** Signs in for real, in this window, and comes back here with what happened. */
function SignInTest({ sso: { test, problems } }: { sso: Sso }) {
  return (
    <Panel
      title="Test"
      action={
        <Button
          size="sm"
          onClick={() => act(async () => location.assign((await read(api.sso.test.$post())).url))}
        >
          Test sign-in
        </Button>
      }
    >
      <p className="flex items-start gap-2 p-4">
        {test ? (
          <>
            {test.ok ? (
              <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
            ) : (
              <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
            )}
            <span className="min-w-0 wrap-anywhere">
              {test.ok
                ? `${test.email} signs in as ${organizationRoleLabel[test.role!].toLowerCase()}.`
                : test.reason}{" "}
              {test.ok && test.reason} <Time at={test.at} className="text-muted-foreground" />
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">Not tested since the last change.</span>
        )}
      </p>
      {problems.length > 0 && (
        <div className="border-t">
          <p className="px-4 pt-3 text-xs font-medium">Problems of the last 30 days</p>
          <ul className="px-4 py-2">
            {problems.map((p) => (
              <li key={p.at} className="flex gap-3 py-1">
                <span className="min-w-0 flex-1 wrap-anywhere">
                  {p.who && <span className="font-medium">{p.who}: </span>}
                  {p.reason}
                </span>
                <Time at={p.at} className="text-xs text-muted-foreground" />
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}

/** Accounts end in Shift when they end in the directory, not with the next sign-in. */
function Directory({ scim }: { scim: Sso["scim"] }) {
  const [token, setToken] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const turnOn = () =>
    act(async () => {
      setToken((await read(api.sso.scim.$post())).token);
      await refreshSettings();
    });
  return (
    <Panel
      title="Accounts from the directory"
      action={
        <>
          <Button size="sm" onClick={turnOn}>
            {scim.enabled ? "New token" : "Turn on"}
          </Button>
          {scim.enabled && (
            <Button size="sm" variant="ghost" onClick={() => setStopping(true)}>
              Turn off
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4 p-4">
        <p className="text-muted-foreground">
          SCIM. Who is disabled in the directory loses access with its next sync.
        </p>
        {scim.enabled && (
          <div>
            <p className="mb-1.5 text-xs font-medium">Address</p>
            <CopyText text={scim.address} label="Copy address" />
          </div>
        )}
        {token && (
          <div>
            <p className="mb-1.5 text-xs font-medium">Token, shown once</p>
            <CopyText text={token} label="Copy token" />
          </div>
        )}
      </div>
      <Confirm
        open={stopping}
        onClose={() => setStopping(false)}
        title="Stop taking accounts from the directory?"
        action="Turn off"
        run={async () => {
          await read(api.sso.scim.$delete());
          setToken(null);
          await refreshSettings();
        }}
      >
        Everyone keeps their access. Single sign-on stays.
      </Confirm>
    </Panel>
  );
}
