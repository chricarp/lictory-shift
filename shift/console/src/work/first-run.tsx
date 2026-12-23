import { sample } from "@lictory/shift-contracts/sample";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { plural } from "../lib/format.ts";
import { nodeStateLabel } from "../lib/labels.ts";
import { queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { storage } from "../lib/store.ts";
import { leftAt } from "../projects/form.ts";
import { tryRepair } from "../projects/try-repair.ts";
import { newJob } from "../shell/new-job-state.ts";
import { Column } from "../shell/page.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import { SetUp, type Missing } from "./set-up.tsx";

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

/** From nothing to the first job, in any order. A step is done when the other side answered. */
export function FirstRun({ started }: { started: boolean }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState<Missing | null>(() =>
    leftAt() === null ? null : { form: "project" },
  );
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
  // The sample's is there for the sample alone.
  const own = hosts.data.filter((h) => h.config.baseUrl !== sample.origin);
  const host = own.find((h) => h.configured && !h.problem);
  const unfinished = own.find((h) => !h.configured);
  const brokenHost = own.find((h) => h.configured && h.problem);
  const online = fleet.data.machines.filter((n) => n.online && n.state === "active");
  const machine = agent?.wait?.on === "machine" ? undefined : online.find((n) => !n.refusing);
  const [away] = fleet.data.machines.filter((n) => !online.includes(n));

  // Work that Lictory sends needs no project of Shift's own, which would only stand in its way.
  const sender = project
    ? undefined
    : lictory.data.find((c) => c.health !== "disconnected" && c.repositories.length > 0);
  // With an agent and a machine there, the first job is all that is left.
  const choose = {
    run: () => setOpen({ form: "project", ready: agent !== undefined && machine !== undefined }),
  };
  const toLictory = {
    label: "From Lictory",
    run: () => navigate({ to: "/settings/$section", params: { section: "lictory" } }),
  };

  const trial = fleet.data.trialMachine;
  const onSample = project?.repository.fullName === sample.fullName;
  const repair = (label: string) => ({
    label,
    run: () =>
      tryRepair(project!.id, (jobId) => navigate({ to: "/jobs/$jobId", params: { jobId } })),
  });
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
          : [{ label: "Connect", run: () => setOpen({ form: "model" }) }],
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
        ? [toLictory, { label: "Choose", ...choose }]
        : [
            toLictory,
            { label: "By address", ...choose },
            brokenHost
              ? { label: "Fix", run: () => setOpen({ form: "host", host: brokenHost }) }
              : unfinished
                ? {
                    label: "Install app",
                    run: async () =>
                      (await import("../settings/code-hosts.tsx")).finishApp(unfinished),
                  }
                : { label: "Connect", run: () => setOpen({ form: "host" }) },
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
          meta:
            (online.length > 0 && agent?.wait?.text) ||
            (onSample ? "The sample's tests fail on main" : "Say what an agent should do"),
          done: started,
          actions: project
            ? [
                ...(project.policy.repairDefaultBranch ? [repair("Repair the last red run")] : []),
                {
                  label: agent?.wait ? "Queue" : onSample ? "Something else" : "Start",
                  run: () => newJob.set({ projectId: project.id }),
                },
                ...(onSample ? [repair("Repair main")] : []),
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
      </section>
      <SetUp missing={open} onClose={() => setOpen(null)} />
    </Column>
  );
}

const ALERTS = "no-alerts.dismissed";
/** What is worth doing once the first job has run, one thing at a time. */
export function NextUp() {
  const [open, setOpen] = useState<Missing | null>(null);
  const [silent, setSilent] = useState(() => storage.read(ALERTS, false));
  const navigate = useNavigate();
  const projects = useProjects();
  const may = useMaySetUp();
  const alerts = useQuery(queries.notifications());
  const onlySample =
    projects.list.length > 0 &&
    projects.list.every((p) => p.repository.fullName === sample.fullName);
  if (may && onlySample)
    return (
      <Next text="Next: your own repository">
        <Button size="sm" variant="primary" onClick={() => setOpen({ form: "project" })}>
          Choose
        </Button>
        <SetUp missing={open} onClose={() => setOpen(null)} />
      </Next>
    );
  if (!alerts.data?.noAlerts || silent || !projects.list.length) return null;
  return (
    <Next text="Nobody gets alerts yet">
      <Button
        size="sm"
        onClick={() => navigate({ to: "/settings/$section", params: { section: "channels" } })}
      >
        Set up
      </Button>
      <IconButton
        label="Dismiss"
        onClick={() => {
          storage.write(ALERTS, true);
          setSilent(true);
        }}
      >
        <X aria-hidden />
      </IconButton>
    </Next>
  );
}
const Next = ({ text, children }: { text: string; children: ReactNode }) => (
  <div className="flex items-center gap-2 border-b bg-muted/50 px-4 py-2 md:px-5">
    <p className="flex-1">{text}</p>
    {children}
  </div>
);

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
