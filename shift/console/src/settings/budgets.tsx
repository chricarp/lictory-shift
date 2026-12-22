import type { BudgetView } from "@lictory/shift-contracts/usage";
import { useQuery } from "@tanstack/react-query";
import { CircleAlert, Ellipsis, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { api, Failure, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { cost, count, duration } from "../lib/format.ts";
import { client, queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { Chip, Segmented } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { Field, Panel, TextInput } from "../ui/form.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Rows } from "../ui/rows.tsx";
import { Select } from "../ui/select.tsx";
import { microUsd } from "./model-form.ts";

const refresh = () =>
  Promise.all([
    client.invalidateQueries({ queryKey: ["usage"] }),
    // What a profile may start depends on the budgets.
    client.invalidateQueries({ queryKey: ["settings", "profiles"] }),
  ]);
const nameOf = (b: BudgetView) =>
  b.projectId ? (b.project?.name ?? "A project you cannot see") : "Organization";
const periodLabel = { day: "daily", month: "monthly" } as const;

export default function Budgets() {
  const { can } = useMe();
  const manage = can("manageBudgets");
  const query = useQuery(queries.budgets());
  const [editing, setEditing] = useState<BudgetView | "new" | null>(null);
  const [removing, setRemoving] = useState<BudgetView | null>(null);
  return (
    <Panel
      title="Limits"
      action={
        manage && (
          <Button size="sm" onClick={() => setEditing("new")}>
            <Plus aria-hidden />
            New budget
          </Button>
        )
      }
    >
      <Rows query={query} empty="No limits.">
        {(b) => (
          <li
            key={b.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-1.5 border-b px-4 py-2.5 last:border-0 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto]"
          >
            <div className="min-w-0">
              <p className="flex items-center gap-2">
                <span className="truncate font-medium">{nameOf(b)}</span>
                {b.spent && <Chip tone="danger">Spent</Chip>}
              </p>
              <p className="text-xs text-muted-foreground">
                {periodLabel[b.period]} · resets in {duration(Date.parse(b.resetsAt) - Date.now())}
              </p>
            </div>
            <div className="space-y-1.5 max-md:order-last max-md:col-span-2">
              {b.limitMicroUsd !== null && (
                <Meter
                  label={`Cost of ${nameOf(b)}`}
                  used={b.spentMicroUsd}
                  limit={b.limitMicroUsd}
                  text={`${cost(b.spentMicroUsd)} of ${cost(b.limitMicroUsd)}`}
                />
              )}
              {b.limitTokens !== null && (
                <Meter
                  label={`Tokens of ${nameOf(b)}`}
                  used={b.spentTokens}
                  limit={b.limitTokens}
                  text={`${count(b.spentTokens)} of ${count(b.limitTokens)} tokens`}
                />
              )}
            </div>
            {manage ? (
              <Menu
                trigger={
                  <IconButton
                    label={`Actions for the ${periodLabel[b.period]} budget of ${nameOf(b)}`}
                    className="-mr-2"
                  >
                    <Ellipsis aria-hidden />
                  </IconButton>
                }
              >
                <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setEditing(b)}>
                  Edit
                </MenuItem>
                <MenuLine />
                <MenuItem danger icon={<Trash2 aria-hidden />} onSelect={() => setRemoving(b)}>
                  Remove
                </MenuItem>
              </Menu>
            ) : (
              <span />
            )}
            {b.unpricedProfiles.length > 0 && (
              <p className="order-last col-span-full flex gap-1.5 text-xs text-warning">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                Cannot start without a known price: {b.unpricedProfiles.join(" · ")}
              </p>
            )}
          </li>
        )}
      </Rows>
      {editing && (
        <EditBudget budget={editing === "new" ? null : editing} onClose={() => setEditing(null)} />
      )}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={
          removing
            ? `Remove the ${periodLabel[removing.period]} budget of ${nameOf(removing)}?`
            : ""
        }
        action="Remove"
        run={async () => {
          await read(api.budgets[":id"].$delete({ param: { id: removing!.id } }));
          await refresh();
        }}
      >
        Work it holds back starts.
      </Confirm>
    </Panel>
  );
}

function Meter({
  label,
  used,
  limit,
  text,
}: {
  label: string;
  used: number;
  limit: number;
  text: string;
}) {
  const share = Math.min(1, used / limit);
  return (
    <div className="flex items-center gap-3">
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
        aria-valuetext={text}
        className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn(
            "h-full rounded-full",
            share >= 1 ? "bg-destructive" : share >= 0.8 ? "bg-warning" : "bg-ring",
          )}
          style={{ width: `${share * 100}%` }}
        />
      </div>
      <span className="w-40 text-right text-xs text-muted-foreground tabular-nums">{text}</span>
    </div>
  );
}

const ALL = "";
function EditBudget({ budget, onClose }: { budget: BudgetView | null; onClose: () => void }) {
  const projects = useProjects();
  const [projectId, setProjectId] = useState(budget?.projectId ?? ALL);
  const [period, setPeriod] = useState<"day" | "month">(budget?.period ?? "month");
  const [dollars, setDollars] = useState(
    budget?.limitMicroUsd ? String(budget.limitMicroUsd / 1e6) : "",
  );
  const [tokens, setTokens] = useState(budget?.limitTokens ? String(budget.limitTokens) : "");
  return (
    <FormDialog
      title={budget ? "Edit budget" : "New budget"}
      action={budget ? "Save" : "Create"}
      onClose={onClose}
      run={async () => {
        if (!dollars && !tokens) throw new Failure("invalid", "Enter a cost, tokens or both.");
        const json = {
          projectId: projectId || null,
          period,
          limitMicroUsd: dollars ? microUsd(dollars) : null,
          limitTokens: tokens ? Number(tokens) : null,
        };
        await read<unknown>(
          budget
            ? api.budgets[":id"].$put({ param: { id: budget.id }, json })
            : api.budgets.$post({ json }),
        );
        await refresh();
        onClose();
      }}
    >
      <Field label="For">
        {({ id }) => (
          <Select
            id={id}
            value={projectId}
            onChange={setProjectId}
            options={[
              { value: ALL, label: "The whole organization" },
              ...projects.list.map((p) => ({ value: p.id, label: p.name })),
              ...(budget?.projectId && !projects.byId(budget.projectId)
                ? [{ value: budget.projectId, label: nameOf(budget) }]
                : []),
            ]}
          />
        )}
      </Field>
      <div>
        <p className="mb-1.5 text-xs font-medium">Resets</p>
        <Segmented
          label="Resets"
          value={period}
          onChange={setPeriod}
          options={[
            { value: "day", label: "Every day" },
            { value: "month", label: "Every month" },
          ]}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Cost in dollars" optional>
          {(wiring) => (
            <TextInput
              wiring={wiring}
              type="number"
              min="0.01"
              step="0.01"
              value={dollars}
              onChange={(e) => setDollars(e.target.value)}
            />
          )}
        </Field>
        <Field
          label="Tokens"
          optional
          hint={Number(tokens) >= 10_000 ? count(Number(tokens)) : null}
        >
          {(wiring) => (
            <TextInput
              wiring={wiring}
              type="number"
              min="1"
              step="1"
              value={tokens}
              onChange={(e) => setTokens(e.target.value)}
            />
          )}
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        Once spent, nothing starts and no model answers until it resets.
      </p>
    </FormDialog>
  );
}
