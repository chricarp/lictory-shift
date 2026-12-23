import { lazy } from "../lib/code.ts";
import { sample } from "@lictory/shift-contracts/sample";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Check, X } from "lucide-react";
import { Suspense, useState, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { plural } from "../lib/format.ts";
import { nodeStateLabel } from "../lib/labels.ts";
import { queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { leftAt } from "../projects/form.ts";
import { tryRepair } from "../projects/try-repair.ts";
import type { Host } from "../settings/code-hosts.tsx";
import type { Connection } from "../settings/models.tsx";
import { newJob } from "../shell/new-job-state.ts";
import { Column } from "../shell/page.tsx";
import { Button } from "../ui/button.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";

// Most visits to Work never need these.
const codeHosts = () => import("../settings/code-hosts.tsx");
const AddNode = lazy(() => import("../fleet/dialogs.tsx"), "AddNode");
const NewProject = lazy(() => import("../projects/projects.tsx"), "NewProject");
const EditHost = lazy(codeHosts, "EditHost");
const EditConnection = lazy(() => import("../settings/models.tsx"), "EditConnection");

/** Whether this person can bring an empty organization to its first job. */
export function useMaySetUp() {
  const { can } = useMe();
  return (["manageConnections", "manageFleet", "manageAgents", "createProject"] as const).every(
    can,
  );
}

type Step = {
  title: string;
  /** What it is, or what was found. */
  meta: string;
  done: boolean;
  problem?: string | null | undefined;
  actions: { label: string; run: () => unknown }[];
};
type Open =
  | { form: "model"; connection: Connection | null }
  | { form: "host"; host: Host | null }
  | { form: "project" | "machine" };

/** From nothing to the first job, in any order. A step is done when the other side answered. */
export function FirstRun({ started }: { started: boolean }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState<Open | null>(() =>
    leftAt() === null ? null : { form: "project" },
  );
  const close = () => setOpen(null);
  const alerts = useQuery(queries.notifications());
  const models = useQuery(queries.models());
  const hosts = useQuery(queries.connections());
  const fleet = useQuery({ ...queries.fleet(), refetchInterval: 15_000 });
  const projects = useProjects();
  const [project] = projects.startable;
  const lictory = useQuery(queries.lictory());
  const agents = useQuery(queries.agents(false, project?.id));
  const all = [models, hosts, fleet, agents, lictory];
  const failed = all.find((q) => q.isError && !q.data);
  if (failed)
    return (
      <Failed
        error={failed.error}
        retry={() => all.filter((q) => q.isError).forEach((q) => void q.refetch())}
      />
    );
  if (
    !models.data ||
    !hosts.data ||
    !fleet.data ||
    !agents.data ||
    !lictory.data ||
    !projects.ready
  )
    return <RowsLoading rows={4} />;

  const enabled = models.data.filter((m) => m.enabled);
  const model = enabled.find((m) => !m.problem && (m.checkedAt || m.settings?.codingTool));
  const brokenModel = enabled.find((m) => m.problem && m.settings);
  const agent = agents.data.find((p) => !p.problem && p.connection?.id === model?.id);
  const host = hosts.data.find((h) => h.configured && !h.problem);
  const unfinished = hosts.data.find((h) => !h.configured);
  const brokenHost = hosts.data.find((h) => h.configured && h.problem);
  const online = fleet.data.machines.filter((n) => n.online && n.state === "active");
  const machine = agent?.wait?.on === "machine" ? undefined : online.find((n) => !n.refusing);
  const [away] = fleet.data.machines.filter((n) => !online.includes(n));
  const pool = fleet.data.pools.find((p) => p.isDefault);

  // Work that Lictory sends needs no project of Shift's own, which would only stand in its way.
  const sender = project
    ? undefined
    : lictory.data.find((c) => c.health !== "disconnected" && c.repositories.length > 0);
  const toLictory = {
    label: "From Lictory",
    run: () => navigate({ to: "/settings/$section", params: { section: "lictory" } }),
  };

  const trial = fleet.data.trialMachine;
  const steps: Step[] = [
    {
      title: "Connect a model",
      meta: agent
        ? [agent.name, agent.model].filter(Boolean).join(" · ") +
          (model?.settings?.codingTool ? " · the first job checks its sign-in" : "")
        : "A key, a plan, or a server of your own",
      done: agent !== undefined,
      problem: agent ? null : brokenModel?.problem,
      actions:
        !agent && brokenModel
          ? [
              {
                label: "Fix",
                run: () => setOpen({ form: "model", connection: brokenModel }),
              },
            ]
          : [{ label: "Connect", run: () => setOpen({ form: "model", connection: null }) }],
    },
    {
      title: "Choose a repository",
      meta: project
        ? `${project.name} · ${project.repository.fullName}`
        : sender
          ? `From Lictory · ${sender.name} · ${plural(sender.repositories.length, "repository", "repositories")}`
          : host
            ? `${host.name} is connected`
            : "From GitHub or GitLab, or a public one by its address",
      done: project !== undefined || sender !== undefined,
      problem: project || sender || host ? null : brokenHost?.problem,
      actions: host
        ? [toLictory, { label: "Choose", run: () => setOpen({ form: "project" }) }]
        : [
            toLictory,
            { label: "By address", run: () => setOpen({ form: "project" }) },
            brokenHost
              ? { label: "Fix", run: () => setOpen({ form: "host", host: brokenHost }) }
              : unfinished
                ? {
                    label: "Install app",
                    run: async () => (await codeHosts()).finishApp(unfinished),
                  }
                : { label: "Connect", run: () => setOpen({ form: "host", host: null }) },
          ],
    },
    trial
      ? {
          title: "This computer",
          meta: "Starting the trial machine…",
          done: false,
          problem:
            trial === "late"
              ? "Still waiting. Run docker compose --project-directory ~/.lictory-shift-try logs machine"
              : null,
          actions: [],
        }
      : {
          title: "Add a machine",
          meta: machine
            ? machine.name
            : "Linux with Docker. Agents run on it, each in a container.",
          done: machine !== undefined,
          problem:
            machine || !(online.length || away)
              ? null
              : online.length
                ? (agent?.wait?.text ?? `${online[0]!.name} takes no work.`)
                : `${away!.name} is ${away!.online ? nodeStateLabel[away!.state].toLowerCase() : "offline"}.`,
          actions: [
            { label: "Add", run: () => setOpen({ form: "machine" }) },
            ...(online[0] || away
              ? [
                  {
                    label: "Fix",
                    run: () =>
                      navigate({
                        to: "/machines/$nodeId",
                        params: { nodeId: (online[0] ?? away)!.id },
                      }),
                  },
                ]
              : []),
          ],
        },
    sender
      ? {
          title: "Start an agent in Lictory",
          meta: agent?.wait?.text ?? "Choose an agent of Shift for one there",
          done: started,
          actions: [
            { label: "Open Lictory", run: () => window.open(sender.url, "_blank", "noopener") },
          ],
        }
      : {
          title: "Start the first job",
          meta: (online.length > 0 && agent?.wait?.text) || "Say what an agent should do",
          done: started,
          actions: project
            ? [
                ...(project.policy.repairDefaultBranch
                  ? [
                      {
                        label: "Repair the last red run",
                        run: () =>
                          tryRepair(project.id, (jobId) =>
                            navigate({ to: "/jobs/$jobId", params: { jobId } }),
                          ),
                      },
                    ]
                  : []),
                {
                  label: agent?.wait ? "Queue" : "Start",
                  run: () =>
                    newJob.set({
                      projectId: project.id,
                      ...(project.repository.fullName === sample.fullName && { task: sample.task }),
                    }),
                },
              ]
            : [],
        },
  ];
  const next = steps.findIndex((s) => !s.done);
  return (
    <Column>
      <section aria-labelledby="first-run">
        <div className="mb-3 flex items-baseline justify-between">
          <h2 id="first-run" className="text-base font-semibold">
            Get started
          </h2>
          <p className="text-xs text-muted-foreground tabular-nums">
            {steps.filter((s) => s.done).length} of {steps.length} done
          </p>
        </div>
        <ol className="overflow-hidden rounded-xl bg-card shadow-edge">
          {steps.map((step, i) => (
            <StepRow key={step.title} step={step} number={i + 1} next={i === next} />
          ))}
        </ol>
        {alerts.data?.noAlerts && (
          <p className="mt-3 text-sm text-muted-foreground">
            Nobody gets alerts yet.{" "}
            <Link
              to="/settings/$section"
              params={{ section: "channels" }}
              className="font-medium text-foreground underline underline-offset-3"
            >
              Set up alerts
            </Link>
          </p>
        )}
      </section>
      <Suspense>
        {open?.form === "model" && <EditConnection connection={open.connection} onClose={close} />}
        {open?.form === "host" && <EditHost host={open.host} onClose={close} />}
        {open?.form === "project" && <NewProject onClose={close} onMade={close} />}
        {open?.form === "machine" && pool && (
          <AddNode
            poolId={pool.id}
            pools={fleet.data.pools}
            nodes={fleet.data.machines}
            release={fleet.data.release}
            onClose={close}
          />
        )}
      </Suspense>
    </Column>
  );
}

/** Who has seen the sample work wants it for their own code. */
export function OwnRepository() {
  const [open, setOpen] = useState(false);
  const projects = useProjects();
  const may = useMaySetUp();
  if (!may || !projects.list.length) return null;
  if (projects.list.some((p) => p.repository.fullName !== sample.fullName)) return null;
  return (
    <div className="flex items-center gap-3 border-b bg-muted/50 px-4 py-2 md:px-5">
      <p className="flex-1">Next: your own repository</p>
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
        Choose
      </Button>
      <Suspense>{open && <NewProject onClose={() => setOpen(false)} />}</Suspense>
    </div>
  );
}

function StepRow({ step, number, next }: { step: Step; number: number; next: boolean }) {
  const { title, meta, done, problem, actions } = step;
  const mark: ReactNode = done ? <Check /> : problem ? <X /> : number;
  return (
    <li
      aria-current={next ? "step" : undefined}
      className="flex min-h-15 items-center gap-3.5 border-b px-4 py-2.5 last:border-0 max-sm:flex-wrap max-sm:gap-y-2"
    >
      <span
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums [&>svg]:size-3.5",
          done
            ? "bg-success/12 text-success"
            : problem
              ? "bg-destructive/12 text-destructive"
              : next
                ? "bg-ink text-ink-foreground"
                : "text-muted-foreground shadow-edge",
        )}
        aria-hidden
      >
        {mark}
      </span>
      <div className="min-w-0 flex-1 max-sm:min-w-44">
        <h3 className="font-medium">
          {title}
          {done && <span className="sr-only">, done</span>}
        </h3>
        <p
          className={cn(
            "text-xs leading-4 break-words",
            problem ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {problem ?? meta}
        </p>
      </div>
      {!done && actions.length > 0 && (
        <span className="ml-auto flex shrink-0 gap-2">
          {actions.map(({ label, run }, i) => (
            <Button
              key={label}
              size="sm"
              variant={i < actions.length - 1 ? "ghost" : next ? "primary" : "secondary"}
              aria-label={`${label}: ${title}`}
              onClick={run}
            >
              {label}
            </Button>
          ))}
        </span>
      )}
    </li>
  );
}
