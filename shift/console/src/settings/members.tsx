import type { OrganizationRole } from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { Ellipsis, KeyRound, ShieldOff, UserMinus, UserPlus, X } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { since, fullTime } from "../lib/format.ts";
import { organizationRoleLabel } from "../lib/labels.ts";
import { client, queries, refreshSettings } from "../lib/queries.ts";
import { meQuery, useMe } from "../lib/session.ts";
import { Avatar } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { Field, Panel, TextInput } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { CopyText, Row, Rows } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { act } from "../ui/toast.tsx";
import { SettingsActions } from "./settings.tsx";

const meaning: Record<OrganizationRole, string> = {
  owner: "Everything, and every private project",
  admin: "Everything except owners",
  operator: "Machines and usage. No code",
  member: "Starts jobs, creates projects",
  viewer: "Reads projects and jobs",
};
type Link = { title: string; link: string; expiresAt: string };

export default function Members() {
  const { me, can } = useMe();
  const members = useQuery(queries.members());
  const invitations = useQuery(queries.invitations());
  const former = useQuery(queries.formerMembers());
  const [erasing, setErasing] = useState<{ id: string; name: string } | null>(null);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const [link, setLink] = useState<Link | null>(null);
  const owners = can("manageOwners");
  const roles = (Object.keys(meaning) as OrganizationRole[])
    .filter((role) => role !== "owner" || owners)
    .map((value) => ({ value, label: organizationRoleLabel[value], note: meaning[value] }));
  const nameOf = (id: string) => members.data?.find((m) => m.id === id)?.name;
  const refresh = () =>
    Promise.all([refreshSettings(), client.invalidateQueries({ queryKey: meQuery.queryKey })]);
  return (
    <>
      <SettingsActions>
        <Button onClick={() => setInviting(true)}>
          <UserPlus aria-hidden />
          Invite
        </Button>
      </SettingsActions>
      <Panel>
        <Rows query={members} empty="Nobody is here.">
          {(m) => {
            const role = m.role as OrganizationRole;
            const mayEdit = role !== "owner" || owners;
            return (
              <Row
                key={m.id}
                icon={<Avatar name={m.name} size="md" />}
                title={m.id === me?.person.id ? `${m.name} (you)` : m.name}
                meta={
                  <>
                    {m.email}
                    {m.signedInAt && ` · signed in ${since(m.signedInAt)}`}
                    {m.secondFactor && " · second factor"}
                  </>
                }
              >
                {mayEdit ? (
                  <Select
                    look="quiet"
                    label={`Role of ${m.name}`}
                    value={role}
                    options={roles}
                    onChange={(next) =>
                      void act(async () => {
                        await read(
                          api.members[":userId"].$put({
                            param: { userId: m.id },
                            json: { role: next },
                          }),
                        );
                        await refresh();
                      }, `${m.name} is now ${organizationRoleLabel[next].toLowerCase()}`)
                    }
                  />
                ) : (
                  <span className="px-2.5 text-muted-foreground">
                    {organizationRoleLabel[role]}
                  </span>
                )}
                {mayEdit && (
                  <Menu
                    trigger={
                      <IconButton label={`Actions for ${m.name}`} className="-mr-2">
                        <Ellipsis aria-hidden />
                      </IconButton>
                    }
                  >
                    <MenuItem
                      icon={<KeyRound aria-hidden />}
                      onSelect={() =>
                        act(async () => {
                          const made = await read(
                            api.members[":userId"].reset.$post({ param: { userId: m.id } }),
                          );
                          setLink({ title: `Password link for ${m.name}`, ...made });
                        })
                      }
                    >
                      Reset password
                    </MenuItem>
                    {m.secondFactor && (
                      <MenuItem
                        icon={<ShieldOff aria-hidden />}
                        onSelect={() =>
                          act(async () => {
                            await read(
                              api.members[":userId"]["second-factor"].$delete({
                                param: { userId: m.id },
                              }),
                            );
                            await refresh();
                          }, `${m.name} signs in with a password alone until they set up a new one`)
                        }
                      >
                        Remove second factor
                      </MenuItem>
                    )}
                    <MenuLine />
                    <MenuItem
                      danger
                      icon={<UserMinus aria-hidden />}
                      onSelect={() => setRemoving(m)}
                    >
                      Remove
                    </MenuItem>
                  </Menu>
                )}
              </Row>
            );
          }}
        </Rows>
      </Panel>
      <Panel title="Invitations">
        <Rows query={invitations} empty="No open invitations.">
          {(i) => (
            <Row
              key={i.id}
              title={i.email}
              meta={`${organizationRoleLabel[i.role]} · expires ${fullTime(i.expiresAt)}${nameOf(i.createdBy) ? ` · by ${nameOf(i.createdBy)}` : ""}`}
            >
              {(i.role !== "owner" || owners) && (
                <IconButton
                  label={`Revoke the invitation of ${i.email}`}
                  onClick={() =>
                    act(async () => {
                      await read(api.invitations[":id"].$delete({ param: { id: i.id } }));
                      await refreshSettings();
                    }, "Invitation revoked")
                  }
                >
                  <X aria-hidden />
                </IconButton>
              )}
            </Row>
          )}
        </Rows>
      </Panel>
      {(former.data?.length ?? 0) > 0 && (
        <Panel title="Former members">
          <Rows query={former} empty="">
            {(m) => (
              <Row key={m.id} title={m.name} meta={m.email}>
                <Button size="sm" onClick={() => setErasing(m)}>
                  Erase
                </Button>
              </Row>
            )}
          </Rows>
        </Panel>
      )}
      {inviting && (
        <Invite
          roles={roles}
          onClose={() => setInviting(false)}
          onMade={(made) => {
            setInviting(false);
            setLink(made);
          }}
        />
      )}
      {link && (
        <Dialog
          open
          guarded
          onClose={() => setLink(null)}
          title={link.title}
          footer={
            <Button variant="primary" onClick={() => setLink(null)}>
              Done
            </Button>
          }
        >
          <CopyText text={link.link} label="Copy link" />
          <p className="mt-2 text-xs text-muted-foreground">
            Send it yourself: it is not emailed and not shown again. Works once, until{" "}
            {fullTime(link.expiresAt)}.
          </p>
        </Dialog>
      )}
      {removing && (
        <Confirm
          open
          onClose={() => setRemoving(null)}
          title={`Remove ${removing.name}?`}
          action="Remove"
          run={async () => {
            await read(api.members[":userId"].$delete({ param: { userId: removing.id } }));
            await refresh();
          }}
        >
          Their access, API tokens and schedules stop now. Their jobs stay.
        </Confirm>
      )}
      {erasing && (
        <Confirm
          open
          onClose={() => setErasing(null)}
          title={`Erase ${erasing.name}?`}
          action="Erase"
          run={async () => {
            await read(api["former-members"][":userId"].$delete({ param: { userId: erasing.id } }));
            await client.invalidateQueries();
          }}
        >
          Jobs, decisions and the audit log stay and say “Former member”. This cannot be undone.
        </Confirm>
      )}
    </>
  );
}

function Invite({
  roles,
  onClose,
  onMade,
}: {
  roles: readonly { value: OrganizationRole; label: string; note: string }[];
  onClose: () => void;
  onMade: (link: Link) => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrganizationRole>("member");
  return (
    <FormDialog
      title="Invite a person"
      action="Create link"
      onClose={onClose}
      run={async () => {
        const made = await read(api.invitations.$post({ json: { email: email.trim(), role } }));
        await refreshSettings();
        onMade({ title: `Invitation for ${email.trim()}`, ...made });
      }}
    >
      <Field label="Email">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            type="email"
            required
            autoFocus
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        )}
      </Field>
      <Field label="Role">
        {({ id }) => <Select id={id} value={role} onChange={setRole} options={roles} />}
      </Field>
    </FormDialog>
  );
}
