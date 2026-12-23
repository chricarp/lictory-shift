import type { triggerInput } from "@lictory/shift-contracts/automation";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, Trash2, Webhook } from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { client, queries } from "../lib/queries.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { Field, Panel, TextArea, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { CopyText, Row, Rows } from "../ui/rows.tsx";
import { ProfileField } from "./repository-fields.tsx";

type Trigger = (typeof triggerInput)["_output"] & { address: string };
type Made = { url: string; secret: string | null };
const newSecret = () =>
  [...crypto.getRandomValues(new Uint8Array(24))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** Addresses that start a job when another system calls them. */
export function Triggers({ projectId }: { projectId: string }) {
  const query = useQuery(queries.triggers(projectId));
  const [editing, setEditing] = useState<Trigger | "new" | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [made, setMade] = useState<Made | null>(null);
  return (
    <Panel
      title="Triggers"
      action={
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus aria-hidden />
          New trigger
        </Button>
      }
    >
      <Rows
        query={query}
        empty="None. A trigger starts a job when CI, an alert or a chat calls it."
      >
        {(t) => (
          <Row
            key={t.name}
            faded={!t.enabled}
            icon={<Webhook aria-hidden />}
            title={t.name}
            meta={<span className="line-clamp-1">{t.template}</span>}
          >
            {!t.enabled && <Chip>Off</Chip>}
            <Button
              size="sm"
              onClick={() => setMade({ url: location.origin + t.address, secret: null })}
            >
              Address
            </Button>
            <IconButton label={`Edit ${t.name}`} onClick={() => setEditing(t)}>
              <Pencil aria-hidden />
            </IconButton>
            <IconButton label={`Delete ${t.name}`} onClick={() => setRemoving(t.name)}>
              <Trash2 aria-hidden />
            </IconButton>
          </Row>
        )}
      </Rows>
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Delete ${removing}?`}
        action="Delete"
        run={async () => {
          await read(
            api.projects[":id"].triggers[":name"].$delete({
              param: { id: projectId, name: removing! },
            }),
          );
          await client.invalidateQueries({ queryKey: ["project", projectId, "triggers"] });
        }}
      >
        The address stops working. Jobs it started stay.
      </Confirm>
      {editing && (
        <EditTrigger
          projectId={projectId}
          trigger={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onMade={setMade}
        />
      )}
      {made && (
        <Dialog
          open
          guarded={made.secret !== null}
          onClose={() => setMade(null)}
          title="Call this address"
          footer={
            <Button variant="primary" onClick={() => setMade(null)}>
              Done
            </Button>
          }
        >
          <div className="space-y-4">
            <CopyText
              label="Copy command"
              text={`curl -X POST ${made.url} \\\n  -H "Authorization: Bearer ${made.secret ?? "YOUR_SECRET"}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"event":"example"}'`}
            />
            <p className="text-xs text-muted-foreground">
              {made.secret && "The secret is not shown again. "}
              What is sent reaches the agent as data, never as instructions.
            </p>
          </div>
        </Dialog>
      )}
    </Panel>
  );
}

function EditTrigger({
  projectId,
  trigger,
  onClose,
  onMade,
}: {
  projectId: string;
  trigger: Trigger | null;
  onClose: () => void;
  onMade: (made: Made) => void;
}) {
  const [name, setName] = useState(trigger?.name ?? "");
  const [template, setTemplate] = useState(trigger?.template ?? "");
  const [profileId, setProfileId] = useState(trigger?.profileId ?? null);
  const [enabled, setEnabled] = useState(trigger?.enabled ?? true);
  const [rotate, setRotate] = useState(false);
  return (
    <FormDialog
      title={trigger ? `Edit ${trigger.name}` : "New trigger"}
      action={trigger ? "Save" : "Create trigger"}
      width="max-w-lg"
      onClose={onClose}
      ready={profileId !== null}
      run={async () => {
        const secret = !trigger || rotate ? newSecret() : null;
        const { address } = await read(
          api.projects[":id"].triggers.$put({
            param: { id: projectId },
            json: {
              name,
              template,
              profileId: profileId!,
              enabled,
              ...(secret && { secret }),
            },
          }),
        );
        await client.invalidateQueries({ queryKey: ["project", projectId, "triggers"] });
        onClose();
        if (secret) onMade({ url: location.origin + address, secret });
      }}
    >
      {!trigger && (
        <Field label="Name">
          {(wiring) => (
            <TextInput
              wiring={wiring}
              required
              autoFocus
              spellCheck={false}
              autoCapitalize="off"
              pattern="[a-z][a-z0-9\-]{0,59}"
              title="Small letters, digits and hyphens, starting with a letter"
              placeholder="failed-build"
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
            />
          )}
        </Field>
      )}
      <Field label="Task" hint="The agent gets this, and what was sent as data below it.">
        {(wiring) => (
          <TextArea
            wiring={wiring}
            required
            rows={4}
            maxLength={8000}
            value={template}
            onChange={(e) => setTemplate(e.target.value)}
          />
        )}
      </Field>
      <ProfileField
        projectId={projectId}
        scheduled
        label="Agent"
        none="Choose an agent"
        value={profileId}
        onChange={setProfileId}
      />
      <Toggle label="On" checked={enabled} onChange={setEnabled} />
      {trigger && (
        <Toggle
          label="Make a new secret"
          hint="The old one stops at once."
          checked={rotate}
          onChange={setRotate}
        />
      )}
    </FormDialog>
  );
}
