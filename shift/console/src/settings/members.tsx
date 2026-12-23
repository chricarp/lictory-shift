import {
  organizationGrants,
  type OrganizationRole,
  type ProjectRole,
} from "@lictory/shift-contracts";
import { useQuery } from "@tanstack/react-query";
import { Link as A } from "@tanstack/react-router";
import {
  Ellipsis,
  Folder,
  KeyRound,
  ScrollText,
  ShieldOff,
  UserMinus,
  UserPlus,
  X,
} from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { since, fullTime, plural } from "../lib/format.ts";
import { organizationRoleLabel, projectRoleLabel } from "../lib/labels.ts";
import { client, queries, refreshSettings } from "../lib/queries.ts";
import { meQuery, useMe } from "../lib/session.ts";
import { Avatar } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { Find, MANY } from "../ui/find.tsx";
import { Field, Panel, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { CopyText, Row, Rows } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { act } from "../ui/toast.tsx";
import { SettingsActions } from "./settings.tsx";

const meaning: Record<OrganizationRole, string> = {
  owner: "Everything, and every private project",
  admin: "Everything except owners",
  member: "Starts jobs, creates projects",
  viewer: "Reads projects and jobs",
};
type Made = { kind: "token" | "trigger"; id: string; name: string }[];
type Seat = { name: string; projects: { id: string; name: string; role: ProjectRole }[] };
type Link = { title: string; link: string; expiresAt: string };

export default function Members() {
  const { me, can } = useMe();
  const members = useQuery(queries.members());
  const invitations = useQuery(queries.invitations());
  const former = useQuery(queries.formerMembers());
  const [erasing, setErasing] = useState<{ id: string; name: string } | null>(null);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<{
    id: string;
    name: string;
    made: Made;
    openJobs: number;
  } | null>(null);
  const [keep, setKeep] = useState(false);
  const [settling, setSettling] = useState<{ id: string; name: string; made: Made } | null>(null);
  const [link, setLink] = useState<Link | null>(null);
  const [term, setTerm] = useState("");
  const [seat, setSeat] = useState<Seat | null>(null);
  const owners = can("manageOwners");
  const roles = (Object.keys(meaning) as OrganizationRole[])
    .filter((role) => role !== "owner" || owners)
    .map((value) => ({ value, label: organizationRoleLabel[value], note: meaning[value] }));
  const wanted = term.trim().toLowerCase();
  const found = members.data?.filter((m) =>
    `${m.name} ${m.email} ${organizationRoleLabel[m.role as OrganizationRole]}`
      .toLowerCase()
      .includes(wanted),
  );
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
      {(members.data?.length ?? 0) > MANY && (
        <Find label="Find by name or role" value={term} onChange={setTerm} />
      )}
      <Panel>
        <Rows query={{ ...members, data: found }} empty="Nobody matches.">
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
                    {m.readsAudit && " · reads the audit log"}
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
                    {m.projects.length > 0 && (
                      <MenuItem icon={<Folder aria-hidden />} onSelect={() => setSeat(m)}>
                        Added to {plural(m.projects.length, "project")}
                      </MenuItem>
                    )}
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
                    {!organizationGrants[role].includes("readAudit") && (
                      <MenuItem
                        icon={<ScrollText aria-hidden />}
                        onSelect={() =>
                          act(
                            async () => {
                              await read(
                                api.members[":userId"].audit.$put({
                                  param: { userId: m.id },
                                  json: { reads: !m.readsAudit },
                                }),
                              );
                              await refresh();
                            },
                            m.readsAudit
                              ? `${m.name} no longer reads the audit log`
                              : `${m.name} reads the audit log`,
                          )
                        }
                      >
                        {m.readsAudit ? "Take away the audit log" : "Let them read the audit log"}
                      </MenuItem>
                    )}
                    <MenuLine />
                    <MenuItem
                      danger
                      icon={<UserMinus aria-hidden />}
                      onSelect={() => {
                        setKeep(false);
                        setRemoving(m);
                      }}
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
              <Row
                key={m.id}
                title={m.name}
                meta={
                  <>
                    {m.email}
                    {m.made.length > 0 && (
                      <span className="text-warning"> · still working: {listed(m.made)}</span>
                    )}
                  </>
                }
              >
                {m.made.length > 0 && (
                  <Button
                    size="sm"
                    onClick={() => {
                      setKeep(false);
                      setSettling(m);
                    }}
                  >
                    Decide
                  </Button>
                )}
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
      {seat && (
        <Dialog open onClose={() => setSeat(null)} title={`Projects of ${seat.name}`}>
          <p className="mb-2 text-xs text-muted-foreground">
            Added by name. Their role in the organization may open more.
          </p>
          <ul className="space-y-1.5">
            {seat.projects.map((p) => (
              <li key={p.id} className="flex justify-between gap-3">
                <A
                  to="/projects/$projectId/access"
                  params={{ projectId: p.id }}
                  className="min-w-0 font-medium wrap-anywhere hover:underline"
                >
                  {p.name}
                </A>
                <span className="text-muted-foreground">{projectRoleLabel[p.role]}</span>
              </li>
            ))}
          </ul>
        </Dialog>
      )}
      {removing && (
        <Confirm
          open
          onClose={() => setRemoving(null)}
          title={`Remove ${removing.name}?`}
          action="Remove"
          run={async () => {
            await read(
              api.members[":userId"].$delete({
                param: { userId: removing.id },
                query: { secrets: keep ? "keep" : "end" },
              }),
            );
            await refresh();
          }}
        >
          Their access, tokens, join commands, model credentials and schedules stop now.
          {removing.openJobs > 0 &&
            ` So ${removing.openJobs === 1 ? "does their open job" : `do their ${removing.openJobs} open jobs`}: the work is saved and can be retried.`}
          {removing.made.length > 0 && <Fate made={removing.made} keep={keep} onKeep={setKeep} />}
        </Confirm>
      )}
      {settling && (
        <Confirm
          open
          onClose={() => setSettling(null)}
          title={`What ${settling.name} left behind`}
          action={keep ? "Keep" : "Stop"}
          run={async () => {
            await read(
              api["former-members"][":userId"].secrets.$delete({
                param: { userId: settling.id },
                query: { secrets: keep ? "keep" : "end" },
              }),
            );
            await refresh();
          }}
        >
          <Fate made={settling.made} keep={keep} onKeep={setKeep} />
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

const listed = (made: Made) => made.map(({ kind, name }) => `${kind} ${name}`).join(", ");

/** Service tokens and triggers work for the organization, and whoever made them may have a copy. */
function Fate(props: { made: Made; keep: boolean; onKeep: (keep: boolean) => void }) {
  return (
    <div className="mt-3 space-y-3 text-foreground">
      <p>They made these for others:</p>
      <ul className="list-disc pl-4">
        {props.made.map(({ kind, id, name }) => (
          <li key={id} className="wrap-anywhere">
            {kind === "token" ? "Service token" : "Trigger"} {name}
          </li>
        ))}
      </ul>
      <Toggle
        label="Keep these working"
        hint="In your name. They may still have a copy."
        checked={props.keep}
        onChange={props.onKeep}
      />
    </div>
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
