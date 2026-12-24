import { codingTools } from "@lictory/shift-contracts/profiles";
import type { CodingTool } from "@lictory/shift-contracts/profiles";
import {
  signInPath,
  type MachineSignIn,
  type PlanView,
  type SignInResult,
} from "@lictory/shift-contracts/sign-ins";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Check, KeyRound, LogOut } from "lucide-react";
import { Suspense, useState } from "react";
import { api, read } from "../lib/api.ts";
import { lazy } from "../lib/code.ts";
import { plural } from "../lib/format.ts";
import { queries, refreshSettings } from "../lib/queries.ts";
import { Time } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Confirm, Dialog, DialogActions } from "../ui/dialog.tsx";
import { Field } from "../ui/form.tsx";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { Select } from "../ui/select.tsx";
import { Problem } from "../ui/states.tsx";
import type { Node } from "./fleet.tsx";

const Terminal = lazy(() => import("./terminal.tsx"));

export const usePlans = () => useQuery(queries.plans());
/** What only a person can change: nobody is signed in, or not for long. */
export const lacks = (m: MachineSignIn) =>
  !m.leaving && (m.state === "none" || m.state === "ended" || m.soon);
export const works = (m: MachineSignIn) =>
  !m.leaving && (m.state === "signed_in" || m.state === "checking");
/** Where to sign in first: a job counted on a machine that lost it. */
const firstLacking = (machines: readonly MachineSignIn[]) =>
  machines.find((m) => m.state === "ended" && lacks(m)) ??
  machines.find((m) => m.soon && lacks(m)) ??
  machines.find(lacks);
const daysLeft = (until: string) =>
  Math.max(1, Math.ceil((Date.parse(until) - Date.now()) / 86_400_000));

/** Where the dialog is open. Links from Work and from notifications lead there too. */
export type SignInSearch = { plan?: string | undefined; machine?: string | undefined };
function useOpen() {
  const navigate = useNavigate();
  return (plan?: string, machine?: string) =>
    void navigate({
      to: "/machines/agents",
      search: plan ? { plan, ...(machine && { machine }) } : {},
      replace: !plan,
    });
}
export function SignInFromLink() {
  const { plan, machine } = useSearch({ from: "/machines/agents" });
  const open = useOpen();
  return plan ? <SignInDialog planId={plan} machineId={machine} onClose={() => open()} /> : null;
}

// Every cell of a large fleet asks: it is sorted once for all of them.
type At = { plan: PlanView; at: MachineSignIn };
const sorted = new WeakMap<readonly PlanView[], Map<string, At[]>>();
function signInsAt(plans: readonly PlanView[], tool: CodingTool, machineId: string): At[] {
  let all = sorted.get(plans);
  if (!all) {
    all = Map.groupBy(
      plans.flatMap((plan) => plan.machines.map((at) => ({ plan, at }))),
      ({ plan, at }) => `${plan.tool} ${at.id}`,
    );
    sorted.set(plans, all);
  }
  return all.get(`${tool} ${machineId}`) ?? [];
}

/**
 * The plans a coding agent is signed in to on one machine: a line each, and nothing without one.
 * Where to sign in next is asked once, above the machines, not in every row.
 */
export function SignIns({ node, tool }: { node: Node; tool: CodingTool }) {
  const { data: plans } = usePlans();
  if (!plans) return null;
  const all = signInsAt(plans, tool, node.id);
  const mine = all.filter(({ plan }) => plan.yours);
  const theirs = all.filter(({ plan }) => !plan.yours);
  return (
    <>
      {mine.map(({ plan, at }) => (
        <SignInLine key={plan.id} plan={plan} at={at} />
      ))}
      {theirs.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground max-md:text-right">
          {theirs.length === 1 ? theirs[0]!.plan.name : `${theirs.length} other plans`}
        </p>
      )}
    </>
  );
}
function SignInLine({ plan, at }: At) {
  const open = useOpen();
  const [leaving, setLeaving] = useState<"here" | "all" | null>(null);
  const { state, soon, until } = at;
  if (at.leaving)
    return <p className="mt-1 text-xs text-muted-foreground">Signing out of {plan.name}</p>;
  if (state === "none") return null;
  if (state === "ended" || soon) {
    return (
      <div className="mt-1 max-md:text-right">
        <p className="text-xs text-destructive">
          {state === "ended"
            ? `${plan.name} signed out`
            : `${plan.name} ends in ${plural(daysLeft(until!), "day")}`}
        </p>
        {at.online && (
          <Button
            size="sm"
            className="mt-1"
            aria-label={`Sign in to ${plan.name} on ${at.name}`}
            onClick={() => open(plan.id, at.id)}
          >
            Sign in
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="mt-1 text-xs max-md:text-right">
      <Menu
        trigger={
          <button
            type="button"
            title={at.account ?? undefined}
            aria-label={`${plan.name} on ${at.name}: ${state === "checking" ? "being checked" : "signed in"}`}
            className="-mx-1 inline-flex max-w-full items-center gap-1 rounded-sm px-1 text-muted-foreground hover:bg-muted hover:text-foreground touch:min-h-10"
          >
            {state === "signed_in" && (
              <Check className="size-3 shrink-0 text-success" aria-hidden />
            )}
            <span className="truncate">
              {state === "checking" ? `Checking ${plan.name}` : plan.name}
            </span>
          </button>
        }
      >
        {at.account && (
          <p className="max-w-64 px-2 py-1.5 text-xs wrap-anywhere text-muted-foreground">
            {at.account}
            {at.checkedAt && (
              <>
                {" · Checked "}
                <Time at={at.checkedAt} />
              </>
            )}
          </p>
        )}
        <MenuItem icon={<KeyRound aria-hidden />} onSelect={() => open(plan.id, at.id)}>
          Sign in again
        </MenuItem>
        <MenuItem icon={<LogOut aria-hidden />} onSelect={() => setLeaving("here")}>
          Sign out here
        </MenuItem>
        {plan.machines.filter(works).length > 1 && (
          <MenuItem icon={<LogOut aria-hidden />} onSelect={() => setLeaving("all")}>
            Sign out everywhere
          </MenuItem>
        )}
      </Menu>
      <SignOut
        plan={leaving ? plan : null}
        machine={leaving === "here" ? at : null}
        onClose={() => setLeaving(null)}
      />
    </div>
  );
}
export function SignOut({
  plan,
  machine,
  onClose,
}: {
  plan: PlanView | null;
  /** Null: everywhere. */
  machine: MachineSignIn | null;
  onClose: () => void;
}) {
  return (
    <Confirm
      open={plan !== null}
      onClose={onClose}
      title={`Sign out of ${plan?.name}${machine ? ` on ${machine.name}` : " everywhere"}?`}
      action="Sign out"
      run={async () => {
        await read(
          api["sign-ins"][":id"]["sign-out"].$post({
            param: { id: plan!.id },
            json: machine ? { machineId: machine.id } : {},
          }),
        );
        await refreshSettings();
      }}
    >
      New jobs wait until somebody signs in again. A running job keeps its copy until it ends.
    </Confirm>
  );
}

/** Where every plan of this person is signed in, and what to press for one more machine. */
export function SignInSummary() {
  const { data: plans } = usePlans();
  const open = useOpen();
  const mine = plans?.filter((p) => p.yours && p.machines.length) ?? [];
  if (!mine.length) return null;
  const lines = mine.map((plan) => {
    const over = plan.machines.filter((m) => m.state === "ended").length;
    const soon = plan.machines.filter((m) => m.soon).length;
    const have = plan.machines.filter(works).length;
    const said = over
      ? `signed out on ${plural(over, "machine")}`
      : soon
        ? `ends soon on ${plural(soon, "machine")}`
        : have
          ? `signed in on ${have} of ${plural(plan.machines.length, "machine")}`
          : "signed in nowhere";
    const well = have > 0 && !over && !soon;
    return (
      <p key={plan.id} className="flex min-h-7 items-center gap-2">
        <span className={well ? "text-muted-foreground" : undefined}>
          <strong className="font-medium">{plan.name}</strong> {said}
        </span>
        {plan.machines.some(lacks) && (
          <Button
            size="sm"
            variant={well ? "ghost" : "secondary"}
            aria-label={`Sign in to ${plan.name}`}
            onClick={() => open(plan.id)}
          >
            {well ? "Sign in on another" : "Sign in"}
          </Button>
        )}
      </p>
    );
  });
  return <div className="basis-full space-y-1">{lines}</div>;
}
/** Where a plan is signed in, in a few words. */
export const whereSignedIn = ({ machines }: PlanView) => {
  const over = machines.filter((m) => m.state === "ended").length;
  const have = machines.filter(works).length;
  if (over) return `Signed out on ${plural(over, "machine")}`;
  return have
    ? `Signed in on ${have} of ${plural(machines.length, "machine")}`
    : "Signed in nowhere";
};

/** The vendor's own sign-in on one machine, and then on the next that lacks it. */
export function SignInDialog({
  planId,
  machineId,
  onClose,
}: {
  planId: string;
  machineId?: string | undefined;
  onClose: () => void;
}) {
  const { data: plans, isFetching } = usePlans();
  const plan = plans?.find((p) => p.id === planId && p.yours);
  const [begun, setBegun] = useState<string | null>(machineId ?? null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [result, setResult] = useState<SignInResult | null>(null);
  const title = plan ? `Sign in to ${plan.name}` : "Sign in";
  const start = (id: string) => {
    setResult(null);
    setRound((n) => n + 1);
    setBegun(id);
  };
  const body = () => {
    // One that was only just connected is on its way.
    if (!plans || (!plan && isFetching)) return <p className="text-muted-foreground">Loading</p>;
    const vendor = plan && codingTools[plan.tool].plan;
    if (!plan || !vendor) return <Problem>This plan is gone, or is somebody else's.</Problem>;
    const { machines } = plan;
    const { label } = codingTools[plan.tool];
    if (!machines.length) return <Problem>No machine has {label}. Add one under Machines.</Problem>;
    const open = machines.filter((m) => m.online);
    const at = machines.find((m) => m.id === (begun ?? (machines.length === 1 && machines[0]!.id)));
    if (!at) {
      const first = chosen ?? (firstLacking(open) ?? open[0])?.id ?? null;
      return (
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (first) start(first);
          }}
        >
          <Field label="Machine" hint="Each machine signs in for itself.">
            {({ id }) => (
              <Select
                id={id}
                value={first}
                onChange={setChosen}
                options={machines.map((m) => ({
                  value: m.id,
                  label: m.name,
                  disabled: !m.online,
                  ...(!m.online ? { note: "Offline" } : works(m) && { note: "Signed in" }),
                }))}
              />
            )}
          </Field>
          <DialogActions>
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={!first}>
              Sign in
            </Button>
          </DialogActions>
        </form>
      );
    }
    if (result) {
      const next = firstLacking(open.filter((m) => m.id !== at.id));
      return (
        <div className="space-y-4">
          {result.account ? (
            <p role="status" className="flex items-center gap-2 wrap-anywhere">
              <Check className="size-4 shrink-0 text-success" aria-hidden />
              Signed in as {result.account} on {at.name}
            </p>
          ) : (
            <Problem>{result.problem ?? `${label} is not signed in.`}</Problem>
          )}
          <DialogActions>
            <Button onClick={onClose}>{result.account ? "Done" : "Close"}</Button>
            {!result.account ? (
              <Button variant="primary" onClick={() => start(at.id)}>
                Try again
              </Button>
            ) : (
              next && (
                <Button variant="primary" onClick={() => start(next.id)}>
                  Sign in on {next.name}
                </Button>
              )
            )}
          </DialogActions>
        </div>
      );
    }
    if (!at.online && !round)
      return <Problem>{at.name} is offline. Sign in there once it is back.</Problem>;
    return (
      <div className="space-y-3">
        <p className="text-muted-foreground">
          {label} on {at.name}. The login stays there.
        </p>
        <Terminal
          key={`${at.id} ${round}`}
          path={signInPath(plan.id, at.id)}
          hosts={vendor.page}
          label={label}
          onResult={(said) => {
            setResult(said);
            void refreshSettings();
          }}
        />
      </div>
    );
  };
  return (
    <Dialog open onClose={onClose} title={title} width="max-w-2xl" guarded>
      <Suspense fallback={<p className="text-muted-foreground">Loading</p>}>{body()}</Suspense>
    </Dialog>
  );
}
