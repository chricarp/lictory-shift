import { useMutation } from "@tanstack/react-query";
import { CircleCheck, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { api, messageOf, read } from "../lib/api.ts";
import { clock } from "../lib/format.ts";
import { useProjects } from "../lib/queries.ts";
import { CopyButton } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { Field, TextInput, Toggle } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Select } from "../ui/select.tsx";
import { Problem } from "../ui/states.tsx";
import { joinCommand } from "./join.ts";
import { refreshFleet, type Node, type Pool } from "./fleet.tsx";

/** One command to paste on a machine, and the moment it joins. */
export function AddNode({
  poolId: first,
  pools,
  nodes,
  onClose,
}: {
  poolId: string;
  pools: readonly Pool[];
  nodes: readonly Node[];
  onClose: () => void;
}) {
  const [poolId, setPoolId] = useState(first);
  const [before] = useState(() => new Set(nodes.map((n) => n.id)));
  const { mutate, data, error, isPending } = useMutation({
    mutationFn: (id: string) => read(api.pools[":id"].enrollments.$post({ param: { id } })),
  });
  // Tokens are for one machine and one pool, so choosing another pool makes a new one.
  useEffect(() => mutate(poolId), [mutate, poolId]);
  const joined = nodes.filter((n) => !before.has(n.id));
  const command = data && joinCommand(data.url, data.token);
  return (
    <Dialog
      open
      onClose={onClose}
      title="Add node"
      width="max-w-xl"
      footer={
        <Button variant={joined.length ? "primary" : "secondary"} onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="space-y-4">
        {pools.length > 1 && (
          <Field label="Pool">
            {({ id }) => (
              <Select
                id={id}
                value={poolId}
                onChange={setPoolId}
                options={pools.map((p) => ({ value: p.id, label: p.name }))}
              />
            )}
          </Field>
        )}
        <div>
          <p className="mb-1.5 text-xs font-medium">Run on the machine</p>
          {error ? (
            <div className="space-y-2">
              <Problem>{messageOf(error)}</Problem>
              <Button size="sm" onClick={() => mutate(poolId)}>
                Try again
              </Button>
            </div>
          ) : (
            <div
              className="flex items-start gap-1 rounded-lg bg-code py-1.5 pr-1.5 pl-3 shadow-edge"
              aria-busy={isPending}
            >
              <code className="min-w-0 flex-1 py-1 font-mono text-xs leading-5 break-all">
                {command ?? <span className="skeleton block h-10" />}
              </code>
              {command && <CopyButton text={command} label="Copy command" />}
            </div>
          )}
          {data && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              Works once, until {clock(data.expiresAt)}. The token is not shown again.
            </p>
          )}
        </div>
        <p role="status" className="flex items-center gap-2 text-muted-foreground">
          {joined.length ? (
            <>
              <CircleCheck className="size-4 text-success" aria-hidden />
              <span className="text-foreground">{joined.map((n) => n.name).join(", ")} joined</span>
            </>
          ) : (
            command && (
              <>
                <LoaderCircle className="size-4 animate-spin" aria-hidden />
                Waiting for the machine to join
              </>
            )
          )}
        </p>
      </div>
    </Dialog>
  );
}

export function EditNode({
  node,
  pools,
  onClose,
}: {
  node: Node;
  pools: readonly Pool[];
  onClose: () => void;
}) {
  const [name, setName] = useState(node.name);
  const [poolId, setPoolId] = useState(node.poolId);
  const run = async () => {
    await read(api.nodes[":id"].$put({ param: { id: node.id }, json: { name, poolId } }));
    await refreshFleet();
    onClose();
  };
  return (
    <FormDialog title="Edit node" action="Save" run={run} onClose={onClose}>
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
      <Field label="Pool">
        {({ id }) => (
          <Select
            id={id}
            value={poolId}
            onChange={setPoolId}
            options={pools.map((p) => ({ value: p.id, label: p.name }))}
          />
        )}
      </Field>
    </FormDialog>
  );
}

export function EditPool({ pool, onClose }: { pool: Pool | null; onClose: () => void }) {
  const projects = useProjects();
  const [name, setName] = useState(pool?.name ?? "");
  const [projectIds, setProjectIds] = useState<readonly string[] | null>(pool?.projectIds ?? null);
  const run = async () => {
    const json = { name, projectIds: projectIds && [...projectIds] };
    await (pool
      ? api.pools[":id"].$put({ param: { id: pool.id }, json })
      : api.pools.$post({ json }));
    await refreshFleet();
    onClose();
  };
  const hidden = projectIds?.filter((id) => !projects.byId(id)).length ?? 0;
  return (
    <FormDialog
      title={pool ? "Edit pool" : "New pool"}
      action={pool ? "Save" : "Create pool"}
      run={run}
      onClose={onClose}
    >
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
      <Toggle
        label="Only for chosen projects"
        checked={projectIds !== null}
        onChange={(only) => setProjectIds(only ? [] : null)}
      />
      {projectIds && (
        <fieldset className="max-h-56 overflow-y-auto rounded-lg shadow-edge">
          <legend className="sr-only">Projects</legend>
          {projects.list.map((p) => (
            <label
              key={p.id}
              className="flex min-h-9 items-center gap-2.5 border-b px-3 last:border-0 hover:bg-muted"
            >
              <input
                type="checkbox"
                className="size-4 accent-(--ink)"
                checked={projectIds.includes(p.id)}
                onChange={(e) =>
                  setProjectIds(
                    e.target.checked
                      ? [...projectIds, p.id]
                      : projectIds.filter((id) => id !== p.id),
                  )
                }
              />
              {p.name}
            </label>
          ))}
          {hidden > 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">And {hidden} you cannot see</p>
          )}
        </fieldset>
      )}
    </FormDialog>
  );
}
