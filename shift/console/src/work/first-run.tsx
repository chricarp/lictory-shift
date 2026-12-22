import { useQuery } from "@tanstack/react-query";
import { Link, type LinkProps } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { cn } from "../lib/cn.ts";
import { queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { newJob } from "../shell/new-job-state.ts";
import { Column } from "../shell/page.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";

/** Whether this person can bring an empty organization to its first job. */
export function useMaySetUp() {
  const { can } = useMe();
  return (["manageConnections", "manageFleet", "manageProfiles", "createProject"] as const).every(
    can,
  );
}
const at = (section: string): LinkProps => ({
  to: "/settings/$section",
  params: { section },
  hash: "new",
});

/** From nothing to the first job. Work shows it until there is one. */
export function FirstRun() {
  const models = useQuery(queries.models());
  const hosts = useQuery(queries.connections());
  const fleet = useQuery(queries.fleet());
  const profiles = useQuery(queries.profiles());
  const projects = useProjects();
  const all = [models, hosts, fleet, profiles];
  const failed = all.find((q) => q.isError && !q.data);
  if (failed)
    return (
      <Failed
        error={failed.error}
        retry={() => all.filter((q) => q.isError).forEach((q) => void q.refetch())}
      />
    );
  if (!models.data || !hosts.data || !fleet.data || !profiles.data || !projects.ready)
    return <RowsLoading rows={6} />;
  const steps: { title: string; meta: string; done: boolean; action: string; link?: LinkProps }[] =
    [
      {
        title: "Connect a model",
        meta: "A provider or a server of your own",
        // An agent may also sign in by itself on the node.
        done: models.data.length > 0 || profiles.data.length > 0,
        action: "Connect",
        link: at("models"),
      },
      {
        title: "Connect your code",
        meta: "GitHub or GitLab",
        done: hosts.data.some((h) => h.configured) || projects.list.length > 0,
        action: "Connect",
        link: at("code-hosts"),
      },
      {
        title: "Add a node",
        meta: "A machine that runs the agents",
        done: fleet.data.nodes.length > 0,
        action: "Add",
        link: { to: "/fleet", hash: "new" },
      },
      {
        title: "Create an agent profile",
        meta: "An agent, its model and what it may do alone",
        done: profiles.data.length > 0,
        action: "Create",
        link: at("profiles"),
      },
      {
        title: "Create a project",
        meta: "A repository agents work in",
        done: projects.list.length > 0,
        action: "Create",
        link: { to: "/projects", hash: "new" },
      },
      {
        title: "Start the first job",
        meta: "What an agent should do",
        done: false,
        action: "Start",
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
          {steps.map(({ title, meta, done, action, link }, i) => {
            const look = i === next ? "solid" : "ghost";
            const label = `${action}: ${title}`;
            return (
              <li
                key={title}
                aria-current={i === next ? "step" : undefined}
                className="flex min-h-15 items-center gap-3.5 border-b px-4 py-2.5 last:border-0"
              >
                <span
                  className={cn(
                    "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums [&>svg]:size-3.5",
                    done
                      ? "bg-success/12 text-success"
                      : i === next
                        ? "bg-ink text-ink-foreground"
                        : "text-muted-foreground shadow-edge",
                  )}
                  aria-hidden
                >
                  {done ? <Check /> : i + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <h3 className={cn("font-medium", done && "text-muted-foreground")}>
                    {title}
                    {done && <span className="sr-only">, done</span>}
                  </h3>
                  {!done && <p className="text-xs leading-4 text-muted-foreground">{meta}</p>}
                </div>
                {!done &&
                  (link ? (
                    <Link {...link} aria-label={label} className={buttonClass(look, "sm")}>
                      {action}
                    </Link>
                  ) : (
                    <Button
                      size="sm"
                      variant={look}
                      aria-label={label}
                      disabled={i !== next}
                      onClick={() => newJob.set({})}
                    >
                      {action}
                    </Button>
                  ))}
              </li>
            );
          })}
        </ol>
      </section>
    </Column>
  );
}
