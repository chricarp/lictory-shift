import { useState } from "react";
import { SetUpSecondFactor } from "../auth/second-factor.tsx";
import { organizationRoleLabel } from "../lib/labels.ts";
import { client } from "../lib/queries.ts";
import { meQuery, secondFactor, signOut, useMe } from "../lib/session.ts";
import { useStore } from "../lib/store.ts";
import { theme } from "../lib/theme.ts";
import { letters, shortcutHelp } from "../shell/shortcuts.ts";
import { themes } from "../shell/sidebar.tsx";
import type { OrganizationRole } from "@lictory/shift-contracts";
import { Avatar, Segmented } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { Field, Panel, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { act } from "../ui/toast.tsx";

export default function Account() {
  const { me } = useMe();
  const chosen = useStore(theme);
  const single = useStore(letters);
  const [open, setOpen] = useState<"set-up" | "remove" | null>(null);
  if (!me) return null;
  const { person, organization } = me;
  const close = () => {
    setOpen(null);
    return client.invalidateQueries({ queryKey: meQuery.queryKey });
  };
  return (
    <>
      <Panel>
        <div className="flex items-center gap-3 p-4">
          <Avatar name={person.name} size="md" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{person.name}</p>
            <p className="truncate text-muted-foreground">{person.email}</p>
          </div>
          <Button onClick={() => act(signOut)}>Sign out</Button>
        </div>
        <dl className="border-t px-4 py-3">
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">{organization.name}</dt>
            <dd>
              {organizationRoleLabel[organization.role as OrganizationRole] ?? organization.role}
            </dd>
          </div>
          {!me.federated && (
            <div className="mt-2 flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">Second factor</dt>
              <dd className="flex items-center gap-2">
                {person.secondFactor ? "On" : "Off"}
                <Button
                  size="sm"
                  onClick={() => setOpen(person.secondFactor ? "remove" : "set-up")}
                >
                  {person.secondFactor ? "Remove" : "Set up"}
                </Button>
              </dd>
            </div>
          )}
        </dl>
      </Panel>
      <Panel title="This browser">
        <div className="space-y-4 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="font-medium">Theme</span>
            <Segmented label="Theme" value={chosen} onChange={theme.set} options={themes} />
          </div>
          <Toggle
            label="Single-key shortcuts"
            hint={
              <button type="button" className="underline" onClick={() => shortcutHelp.set(true)}>
                Show all shortcuts
              </button>
            }
            checked={single}
            onChange={letters.set}
          />
        </div>
      </Panel>
      <p className="text-xs leading-5 text-muted-foreground">
        Lictory Shift {me.version ?? "development version"}. Includes an unofficial fork of{" "}
        <a
          href="https://github.com/pingdotgg/t3code"
          className="underline"
          target="_blank"
          rel="noopener noreferrer"
        >
          T3 Code
        </a>
        , under the MIT license.{" "}
        <a href="/notices.txt" className="underline" target="_blank" rel="noopener noreferrer">
          Notices and licenses
        </a>
      </p>
      {open === "set-up" && (
        <Dialog open guarded title="Set up a second factor" onClose={() => void close()}>
          <SetUpSecondFactor onDone={close} />
        </Dialog>
      )}
      {open === "remove" && <RemoveSecondFactor onClose={() => void close()} />}
    </>
  );
}

function RemoveSecondFactor({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState("");
  return (
    <FormDialog
      title="Remove your second factor"
      action="Remove"
      onClose={onClose}
      run={async () => {
        await secondFactor("remove", { password });
        onClose();
      }}
    >
      <Field label="Password">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            type="password"
            autoComplete="current-password"
            required
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}
