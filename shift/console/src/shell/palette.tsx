import { Dialog } from "@base-ui/react/dialog";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Boxes,
  CirclePause,
  CornerDownLeft,
  LayoutList,
  LogOut,
  Moon,
  OctagonX,
  Play,
  Plus,
  Search,
  Server,
  Settings,
  SquareArrowOutUpRight,
  Sun,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { StateIcon } from "../job/state-icon.tsx";
import { takeStep, type PlainStep } from "../job/steps.ts";
import { openWorkspace } from "../job/workspace.ts";
import { api, read } from "../lib/api.ts";
import { visibleText } from "../lib/format.ts";
import { client, queries, useProjects } from "../lib/queries.ts";
import { signOut, useMe } from "../lib/session.ts";
import { theme } from "../lib/theme.ts";
import { act } from "../ui/toast.tsx";
import { composeJob, palette } from "./new-job-state.ts";
import { useSettingsGroups } from "../settings/sections.ts";
import { KeyTile } from "./sidebar.tsx";
import { resumeEverything, stopping } from "./stopped.tsx";

type Command = {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  run: () => unknown;
};
const stepLabels: Partial<Record<PlainStep, string>> = {
  hold: "Hold this job",
  resume: "Resume this job",
  retry: "Try this job again",
  interrupt: "Interrupt the agent",
  finish: "Finish this job",
};

/** Everything reachable by typing: jobs, projects, pages and what can be done here. */
export default function Palette() {
  const navigate = useNavigate();
  const projects = useProjects();
  const { can } = useMe();
  const [term, setTerm] = useState("");
  const [searched, setSearched] = useState("");
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    const timer = setTimeout(() => setSearched(term.trim()), 150);
    return () => clearTimeout(timer);
  }, [term]);
  const jobId = useRouterState({
    select: (s) => /^\/jobs\/([^/]+)/.exec(s.location.pathname)?.[1],
  });
  const { data: job } = useQuery({ ...queries.job(jobId ?? ""), enabled: Boolean(jobId) });
  const {
    data: found,
    isFetching,
    isPlaceholderData,
  } = useQuery(queries.jobs({ limit: 8, ...(searched && { search: searched }) }));
  /** The jobs shown are the answer to what stands in the field now. */
  const answered = searched === term.trim() && !isPlaceholderData && !isFetching;
  const settings = useSettingsGroups();
  const { data: stopped } = useQuery(queries.stop());
  const { data: fleet } = useQuery({ ...queries.fleet(), enabled: can("readFleet") });

  const close = () => palette.set(false);
  const commands = useMemo((): Command[] => {
    const words = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (label: string) => words.every((w) => label.toLowerCase().includes(w));
    const go = (to: "/" | "/projects" | "/machines" | "/settings") => () => navigate({ to });
    const here = (job ? [...job.steps, ...job.actions] : []).flatMap((step): Command[] => {
      if (step === "openWorkspace")
        return [
          {
            id: step,
            group: job!.name,
            label: "Open workspace",
            icon: <SquareArrowOutUpRight aria-hidden />,
            run: () => openWorkspace(job!.id),
          },
        ];
      const label = stepLabels[step as PlainStep];
      return label
        ? [
            {
              id: step,
              group: job!.name,
              label,
              icon: <CornerDownLeft aria-hidden />,
              run: () => takeStep(job!.id, step as PlainStep),
            },
          ]
        : [];
    });
    const actions: Command[] = [
      ...(projects.startable.length > 0
        ? [
            {
              id: "new",
              group: "Actions",
              label: "New job",
              hint: "N",
              icon: <Plus aria-hidden />,
              run: composeJob,
            },
          ]
        : []),
      ...(!can("manageOrganization")
        ? []
        : stopped
          ? [
              {
                id: "resume",
                group: "Actions",
                label: "Resume everything",
                icon: <Play aria-hidden />,
                run: resumeEverything,
              },
            ]
          : [
              {
                id: "stop",
                group: "Actions",
                label: "Stop everything",
                icon: <OctagonX aria-hidden />,
                run: () => stopping.set(true),
              },
            ]),
      {
        id: "light",
        group: "Actions",
        label: "Theme: light",
        icon: <Sun aria-hidden />,
        run: () => theme.set("light"),
      },
      {
        id: "dark",
        group: "Actions",
        label: "Theme: dark",
        icon: <Moon aria-hidden />,
        run: () => theme.set("dark"),
      },
      {
        id: "out",
        group: "Actions",
        label: "Sign out",
        icon: <LogOut aria-hidden />,
        run: () => act(signOut),
      },
    ];
    const pages: Command[] = [
      {
        id: "work",
        group: "Go to",
        label: "Work",
        icon: <LayoutList aria-hidden />,
        run: go("/"),
      },
      {
        id: "projects",
        group: "Go to",
        label: "Projects",
        icon: <Boxes aria-hidden />,
        run: go("/projects"),
      },
      ...(can("readFleet")
        ? [
            {
              id: "machines",
              group: "Go to",
              label: "Machines",
              icon: <Server aria-hidden />,
              run: go("/machines"),
            },
          ]
        : []),
      {
        id: "settings",
        group: "Go to",
        label: "Settings",
        icon: <Settings aria-hidden />,
        run: go("/settings"),
      },
    ];
    const sections = settings.flatMap((page) =>
      page.sections.map(({ icon: Icon, ...s }) => ({
        id: s.id,
        group: "Settings",
        label: s.title,
        icon: <Icon aria-hidden />,
        run: () => navigate({ to: "/settings/$section", params: { section: s.id } }),
      })),
    );
    const jobs = (found?.jobs ?? []).map((j) => ({
      id: j.id,
      group: "Jobs",
      label: visibleText(j.title),
      hint: j.name,
      icon: <StateIcon state={j.state} />,
      run: () => navigate({ to: "/jobs/$jobId", params: { jobId: j.id } }),
    }));
    if (words.length && found?.next)
      jobs.push({
        id: "all",
        group: "Jobs",
        label: `All jobs with “${term.trim()}”`,
        hint: "",
        icon: <Search aria-hidden />,
        run: () => navigate({ to: "/", search: { q: term.trim() } }),
      });
    const projectCommands = projects.list
      .filter((p) => matches(`${p.name} ${p.key} project`))
      .map((p) => ({
        id: p.id,
        group: "Projects",
        label: p.name,
        icon: <KeyTile name={p.key} />,
        run: () => navigate({ to: "/", search: { project: p.id } }),
      }));
    const machines = (fleet?.machines ?? []).flatMap((n): Command[] => {
      const icon = <Server aria-hidden />;
      const open = {
        id: n.id,
        group: "Machines",
        label: n.name,
        icon,
        run: () => navigate({ to: "/machines/$nodeId", params: { nodeId: n.id } }),
      };
      const drain = {
        id: `drain ${n.id}`,
        group: "Machines",
        label: `Drain ${n.name}`,
        icon: <CirclePause aria-hidden />,
        run: () =>
          act(async () => {
            const param = { id: n.id };
            await read(api.machines[":id"].steps.$post({ param, json: { step: "drain" } }));
            await client.invalidateQueries(queries.fleet());
          }, `${n.name} finishes its jobs and takes no more`),
      };
      return can("manageFleet") && n.steps.includes("drain") ? [open, drain] : [open];
    });
    const known = [
      ...[...here, ...actions, ...pages].filter((c) => matches(`${c.label} ${c.group}`)),
      // "settings" alone means the page, not everything in it.
      ...sections.filter((c) => matches(words.length > 1 ? `${c.label} settings` : c.label)),
    ];
    // Jobs come last, so that nothing moves when they arrive. Until the server answered for this
    // term, only those that match it by name are there: Enter must never open another job.
    return words.length
      ? [
          ...known,
          ...projectCommands,
          ...machines.filter((c) => matches(`${c.label} machine`)),
          ...jobs.filter((j) => answered || matches(`${j.hint} ${j.label}`)),
        ]
      : [...here, ...actions.slice(0, 1), ...jobs.slice(0, 5), ...pages, ...projectCommands];
  }, [term, answered, job, projects.list, found, navigate, can, settings, stopped, fleet]);

  const chosen = Math.min(index, commands.length - 1);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [chosen]);
  const run = (command: Command | undefined) => {
    if (!command) return;
    close();
    void command.run();
  };
  // Enter before the answer means what the answer finds.
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting || !answered) return;
    setWaiting(false);
    run(commands[0]);
  });
  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/35 dark:bg-black/60" />
        <Dialog.Popup className="appear fixed inset-x-0 top-[12vh] z-50 mx-auto flex max-h-[min(30rem,76dvh)] w-[calc(100%-1.5rem)] max-w-xl flex-col overflow-hidden rounded-xl bg-popover shadow-panel outline-none max-md:top-3">
          <Dialog.Title className="sr-only">Search and commands</Dialog.Title>
          <div className="flex shrink-0 items-center gap-2.5 border-b px-4">
            <Search className="size-4 text-muted-foreground" aria-hidden />
            <input
              role="combobox"
              aria-label="Search jobs, projects, machines and commands"
              aria-expanded
              aria-controls={id}
              aria-activedescendant={commands[chosen] ? `${id}-${chosen}` : undefined}
              value={term}
              onChange={(e) => {
                setTerm(e.target.value);
                setIndex(0);
                setWaiting(false);
              }}
              onKeyDown={(e) => {
                const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
                if (step && commands.length) {
                  e.preventDefault();
                  setIndex((chosen + step + commands.length) % commands.length);
                }
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (commands[chosen] || answered) run(commands[chosen]);
                  else setWaiting(true);
                }
              }}
              placeholder="Search or run a command"
              autoComplete="off"
              spellCheck={false}
              className="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none! touch:text-base"
            />
          </div>
          <div
            ref={list}
            id={id}
            role="listbox"
            aria-label="Results"
            className="min-h-0 flex-1 overflow-y-auto p-1.5"
          >
            {commands.map((command, i) => (
              <div key={`${command.group} ${command.id}`} role="presentation">
                {commands[i - 1]?.group !== command.group && (
                  <p
                    role="presentation"
                    className="px-2.5 pt-2.5 pb-1 text-xs font-semibold text-muted-foreground first:pt-1.5"
                  >
                    {command.group}
                  </p>
                )}
                <div
                  id={`${id}-${i}`}
                  role="option"
                  aria-selected={i === chosen}
                  onPointerMove={() => setIndex(i)}
                  onClick={() => run(command)}
                  className="flex min-h-9 items-center gap-2.5 rounded-lg px-2.5 aria-selected:bg-accent touch:min-h-11 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground"
                >
                  {command.icon}
                  <span className="min-w-0 flex-1 truncate">{command.label}</span>
                  {command.hint && (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {command.hint}
                    </span>
                  )}
                </div>
              </div>
            ))}
            {!commands.length && (
              <p className="px-3 py-8 text-center text-muted-foreground">
                {answered ? "Nothing found" : "Searching…"}
              </p>
            )}
          </div>
          <p role="status" className="sr-only">
            {commands.length ? `${commands.length} results` : answered ? "Nothing found" : ""}
          </p>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
