import type { OidcSettings, OrganizationRole } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { CircleCheck, Plus, X } from "lucide-react";
import { useState } from "react";
import { api, Failure, read } from "../lib/api.ts";
import { organizationRoleLabel } from "../lib/labels.ts";
import { queries, refreshSettings } from "../lib/queries.ts";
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
type Tested = { verified: boolean; missing: { name: string; value: string }[] };

export default function SingleSignOn() {
  const { data, error, refetch } = useQuery(queries.sso());
  const [tested, setTested] = useState<Tested | null>(null);
  const [removing, setRemoving] = useState(false);
  if (!data) return error ? <Failed error={error} retry={refetch} /> : <RowsLoading rows={4} />;
  const { settings } = data;
  const value: Draft = settings
    ? { ...settings, domains: settings.domains.join("\n"), clientSecret: "" }
    : blank;
  const test = async (draft: Draft) => {
    const result = await read(api.sso.test.$post({ json: inputOf(draft) }));
    setTested(result);
    return result;
  };
  return (
    <>
      <SettingsForm
        value={value}
        save={async (draft) => {
          if (!(await test(draft)).verified)
            throw new Failure("invalid", "Publish the DNS records above, then save again.");
          await read(api.sso.$put({ json: inputOf(draft) }));
          setTested(null);
          await refreshSettings();
        }}
      >
        {(draft, change) => {
          const edit = (patch: Partial<Draft>) => {
            setTested(null);
            change(patch);
          };
          const mapping = (i: number, patch: Partial<Draft["mappings"][number]>) =>
            change({ mappings: draft.mappings.map((m, n) => (n === i ? { ...m, ...patch } : m)) });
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
                        onChange={(e) => edit({ issuer: e.target.value })}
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
                          onChange={(e) => edit({ clientId: e.target.value })}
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
                          onChange={(e) => edit({ clientSecret: e.target.value })}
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
                        onChange={(e) => edit({ domains: e.target.value })}
                      />
                    )}
                  </Field>
                  <Button
                    disabled={!draft.issuer || !draft.clientId || !lines(draft.domains).length}
                    onClick={() => act(() => test(draft))}
                  >
                    Test
                  </Button>
                  <div aria-live="polite">
                    {tested?.verified && (
                      <p className="flex items-center gap-2">
                        <CircleCheck className="size-4 text-success" aria-hidden />
                        The provider answers and every domain is yours.
                      </p>
                    )}
                    {tested && !tested.verified && (
                      <div className="space-y-3">
                        <p>Publish these TXT records to prove the domains are yours.</p>
                        {tested.missing.map((record) => (
                          <div key={record.name} className="space-y-1.5">
                            <CopyText text={record.name} label="Copy record name" />
                            <CopyText text={record.value} label="Copy record value" />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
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
                          onChange={(e) => mapping(i, { claim: e.target.value })}
                        />
                        <TextInput
                          required
                          aria-label="Value"
                          placeholder="engineering"
                          className="w-auto! min-w-28 flex-1"
                          value={m.value}
                          onChange={(e) => mapping(i, { value: e.target.value })}
                        />
                        <div className="w-32">
                          <Select
                            label="Role"
                            value={m.role}
                            onChange={(role) => mapping(i, { role })}
                            options={roles}
                          />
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
                    hint="Owners can still sign in with a password."
                    checked={draft.enforce}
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
