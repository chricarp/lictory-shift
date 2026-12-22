import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Box,
  ChevronRight,
  CircleAlert,
  Clock,
  Equal,
  Play,
  Plus,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { JobView } from "@lictory/shift-contracts/api";
import { api, messageOf, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { duration } from "../lib/format.ts";
import { harnessLabel, priorityLabel, runtimeModeLabel } from "../lib/labels.ts";
import { client, queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { storage } from "../lib/store.ts";
import { newJob } from "../shell/new-job-state.ts";
import { Kbd } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { TextInput, Toggle } from "../ui/form.tsx";
import { Select } from "../ui/select.tsx";
import { Problem } from "../ui/states.tsx";
import { toast } from "../ui/toast.tsx";
import {
  blank,
  draftFor,
  move,
  projectOf,
  storedDrafts,
  storeDrafts,
  write,
  type Draft,
} from "./drafts.ts";

/** What a person used last: the project, and by project the agent, which seldom fits another. */
type Used = { projectId: string | null; profiles: Record<string, string> };

/** The first line says what the job is about, unless the person writes a title. */
const titleFrom = (task: string) => {
  const line = task
    .trim()
    .split("\n")[0]!
    .replace(/^[#>*\-\s]+/, "")
    .trim();
  return line.length > 80 ? `${line.slice(0, 79).replace(/\s+\S*$/, "")}…` : line;
};
/** The project of the page behind the dialog. */
const useProjectHere = () =>
  useRouterState({
    select: ({ location: { pathname, search } }) => {
      const [, kind, id] = pathname.split("/");
      if (kind === "projects") return id;
      if (kind === "jobs") return client.getQueryData<JobView>(["job", id])?.projectId;
      return pathname === "/" ? (search as { project?: string }).project : undefined;
    },
  });

export default function NewJob() {
  const navigate = useNavigate();
  const { me } = useMe();
  const key = `${me?.organization.id}.${me?.person.id}`;
  const { startable } = useProjects();
  const here = useProjectHere();
  const [used, setUsed] = useState(() =>
    storage.read<Used>(`job.used.${key}`, { projectId: null, profiles: {} }),
  );
  const [projectId, setProjectId] = useState(() =>
    projectOf([newJob.get()?.projectId, here, storedDrafts(key).last, used.projectId], startable),
  );
  const [drafts, setDrafts] = useState(() => {
    const stored = storedDrafts(key);
    const all = projectId ? move(stored, null, projectId) : stored;
    const { task } = newJob.get() ?? {};
    const empty = !draftFor(all, projectId).task;
    return task && empty ? write(all, projectId, { ...blank, task }) : all;
  });
  const draft = draftFor(drafts, projectId);
  const { also } = draft;
  useEffect(() => storeDrafts(key, drafts), [key, drafts]);
  const update = (patch: Partial<Draft>) =>
    setDrafts((all) => write(all, projectId, { ...draftFor(all, projectId), ...patch }));
  const remember = (patch: Partial<Used>) => {
    const next = { ...used, ...patch };
    setUsed(next);
    storage.write(`job.used.${key}`, next);
  };
  const [options, setOptions] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const task = useRef<HTMLTextAreaElement>(null);
  const optionsId = useId();

  const project = startable.find((p) => p.id === projectId);
  const { data: profiles } = useQuery({
    ...queries.profiles(false, project?.id),
    enabled: project !== undefined,
  });
  const usable = profiles?.filter((p) => !p.problem) ?? [];
  const agent =
    profiles?.find((p) => p.id === used.profiles[projectId ?? ""]) ??
    usable.find((p) => p.id === project?.defaultProfileId) ??
    (usable.length === 1 ? usable[0] : undefined);
  const close = () => newJob.set(null);

  /** The pressed button may be gone afterwards, so the last agent takes the focus. */
  const compare = (pressed: HTMLElement, next: readonly string[]) => {
    const form = pressed.closest("form");
    flushSync(() => update({ also: next }));
    form
      ?.querySelector<HTMLElement>(
        `[aria-label^="Agent${next.length ? ` ${next.length + 1}` : ""}:"]`,
      )
      ?.focus();
  };
  const choose = (label: string, form: Element | null) => {
    setProblem(`Choose ${label}.`);
    form
      ?.querySelector<HTMLElement>(`[aria-label="${label === "a project" ? "Project" : "Agent"}"]`)
      ?.focus();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    if (!draft.task.trim()) {
      setProblem("Say what the agent should do.");
      task.current?.focus();
      return;
    }
    if (!project) return choose("a project", form);
    if (agent?.problem) return setProblem(agent.problem);
    if (!agent) return usable.length ? choose("an agent", form) : undefined;
    const json = {
      projectId: project.id,
      title: draft.title.trim() || titleFrom(draft.task),
      task: draft.task.trim(),
      profileId: agent.id,
      baseBranch: draft.branch.trim() || null,
      priority: draft.priority,
      interactive: draft.interactive && !also.length,
      alsoProfileIds: [...also],
    };
    const body = JSON.stringify(json);
    const sent = draft.sent?.body === body ? draft.sent : { body, key: crypto.randomUUID() };
    // Written before it is sent: the page may be gone before the answer is there.
    storeDrafts(key, write(drafts, projectId, { ...draft, sent }));
    update({ sent });
    setBusy(true);
    setProblem(null);
    try {
      const job = await read(
        api.jobs.$post({ json }, { headers: { "idempotency-key": sent.key } }),
      );
      storeDrafts(key, write(drafts, projectId, blank));
      remember({ projectId: project.id });
      client.setQueryData(queries.job(job.id).queryKey, job);
      void client.invalidateQueries({ queryKey: ["jobs"] });
      close();
      toast(also.length ? `${also.length + 1} jobs queued` : `${job.name} queued`);
      void navigate({ to: "/jobs/$jobId", params: { jobId: job.id } });
    } catch (error) {
      setProblem(messageOf(error));
      setBusy(false);
    }
  };
  const chosen = [
    draft.title.trim() && "own title",
    draft.branch.trim() && `from ${draft.branch.trim()}`,
    draft.priority !== "normal" && priorityLabel[draft.priority].toLowerCase(),
    also.length > 0 ? `${also.length + 1} agents` : draft.interactive && "stays open",
  ].filter(Boolean);
  return (
    <Dialog
      open
      onClose={() => {
        if (!busy) close();
      }}
      title="New job"
      hideTitle
      width="max-w-2xl"
      initialFocus={task}
    >
      <form
        onSubmit={submit}
        onKeyDown={(e) => {
          if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit(e);
          }
        }}
      >
        <textarea
          ref={task}
          readOnly={busy}
          value={draft.task}
          onChange={(e) => update({ task: e.target.value })}
          aria-label="Task"
          aria-invalid={problem && !draft.task.trim() ? true : undefined}
          placeholder="What should the agent do?"
          className="block field-sizing-content max-h-[46dvh] min-h-36 w-full resize-none bg-transparent px-5 pt-5 pb-3 text-[15px] leading-6 outline-none! touch:text-base"
        />
        <div className="space-y-2.5 px-4 pb-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              disabled={busy}
              look="pill"
              label="Project"
              placeholder="Choose a project"
              icon={<Box aria-hidden />}
              value={project?.id ?? null}
              onChange={(id) => {
                setDrafts((all) => move(all, projectId, id));
                setProjectId(id);
                setProblem(null);
              }}
              options={startable.map((p) => ({
                value: p.id,
                label: p.name,
                note: p.repository.fullName,
                icon: <Box aria-hidden />,
              }))}
            />
            {project && (
              <Select
                disabled={busy}
                look="pill"
                label="Agent"
                placeholder={profiles && !usable.length ? "No agent can run" : "Choose an agent"}
                icon={<Bot aria-hidden />}
                value={agent?.id ?? null}
                onChange={(id) => {
                  remember({ profiles: { ...used.profiles, [project.id]: id } });
                  setProblem(null);
                }}
                options={(profiles ?? []).map((p) => ({
                  value: p.id,
                  label: p.name,
                  note: p.problem ?? p.wait?.text ?? (p.model || harnessLabel[p.harness]),
                  icon: <Bot aria-hidden />,
                  disabled: Boolean(p.problem),
                }))}
              />
            )}
          </div>
          {project && profiles && <How agent={agent} none={!usable.length} />}
          <div>
            <button
              type="button"
              aria-expanded={options}
              aria-controls={optionsId}
              onClick={() => setOptions(!options)}
              className="-ml-1 flex min-h-7 max-w-full items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground hover:text-foreground touch:min-h-10"
            >
              <ChevronRight
                className={cn("size-3.5 shrink-0 transition-transform", options && "rotate-90")}
                aria-hidden
              />
              Options
              {!options && chosen.length > 0 && (
                <span className="truncate font-normal text-foreground">{chosen.join(", ")}</span>
              )}
            </button>
            {options && (
              <div id={optionsId} className="mt-1.5 space-y-2.5 rounded-lg bg-muted px-3.5 py-3">
                <Option label="Title">
                  {(id) => (
                    <TextInput
                      wiring={{ id, invalid: false }}
                      readOnly={busy}
                      value={draft.title}
                      onChange={(e) => update({ title: e.target.value })}
                      placeholder={titleFrom(draft.task)}
                      maxLength={200}
                    />
                  )}
                </Option>
                <Option label="Base branch">
                  {(id) => (
                    <TextInput
                      wiring={{ id, invalid: false }}
                      readOnly={busy}
                      value={draft.branch}
                      onChange={(e) => update({ branch: e.target.value })}
                      placeholder={project?.repository.defaultBranch ?? "main"}
                      maxLength={250}
                      spellCheck={false}
                      autoCapitalize="off"
                      className="font-mono"
                    />
                  )}
                </Option>
                <Option label="Priority">
                  {(id) => (
                    <Select
                      id={id}
                      disabled={busy}
                      value={draft.priority}
                      onChange={(priority) => update({ priority })}
                      options={priorities}
                    />
                  )}
                </Option>
                {usable.length > 0 && agent && (
                  <div className="flex flex-wrap items-center gap-1.5 sm:pl-28">
                    {also.map((id, i) => (
                      <span key={i} className="inline-flex items-center">
                        <Select
                          disabled={busy}
                          look="pill"
                          label={`Agent ${i + 2}`}
                          value={id}
                          onChange={(next) => update({ also: also.with(i, next) })}
                          options={usable.map((p) => ({
                            value: p.id,
                            label: p.name,
                            icon: <Bot aria-hidden />,
                          }))}
                        />
                        <IconButton
                          label={`Remove agent ${i + 2}`}
                          disabled={busy}
                          onClick={(e) =>
                            compare(
                              e.currentTarget,
                              also.filter((_, n) => n !== i),
                            )
                          }
                        >
                          <X aria-hidden />
                        </IconButton>
                      </span>
                    ))}
                    {also.length < 2 && (
                      <Button
                        size="sm"
                        disabled={busy}
                        title="Several agents do the task. You keep one result."
                        onClick={(e) => {
                          const next = usable.find(
                            (p) => p.id !== agent.id && !also.includes(p.id),
                          );
                          compare(e.currentTarget, [...also, (next ?? usable[0]!).id]);
                        }}
                      >
                        <Plus aria-hidden />
                        {also.length ? "Another agent" : "Compare agents"}
                      </Button>
                    )}
                  </div>
                )}
                {!also.length && (
                  <Toggle
                    label="Keep open"
                    hint="Waits for your messages after each turn, until you finish it"
                    checked={draft.interactive}
                    onChange={(interactive) => update({ interactive })}
                    disabled={busy}
                  />
                )}
              </div>
            )}
          </div>
          {problem && <Problem>{problem}</Problem>}
        </div>
        <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t bg-popover px-4 py-3">
          <Button variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy}>
            {agent?.wait ? "Queue" : "Start"}
            {also.length > 0 && ` ${also.length + 1} jobs`}
            <span className="touch:hidden" aria-hidden>
              <Kbd keys="mod+↵" />
            </span>
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
const priorities = [
  {
    value: "urgent",
    label: priorityLabel.urgent,
    icon: <ArrowUp className="text-destructive" aria-hidden />,
  },
  { value: "normal", label: priorityLabel.normal, icon: <Equal aria-hidden /> },
  { value: "low", label: priorityLabel.low, icon: <ArrowDown aria-hidden /> },
] as const;

function Option({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex items-center gap-3 max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
      <label htmlFor={id} className="w-25 shrink-0 text-xs font-medium">
        {label}
      </label>
      <div className="min-w-0 flex-1">{children(id)}</div>
    </div>
  );
}

type Profile = Awaited<
  ReturnType<NonNullable<ReturnType<typeof queries.profiles>["queryFn"]>>
>[number];
/** How the agent works and whether it can begin: what a person has to know before they walk away. */
function How({ agent, none }: { agent: Profile | undefined; none: boolean }) {
  const { can } = useMe();
  if (!agent)
    return none ? (
      <p role="status" className="flex items-center gap-2 px-1 text-xs text-destructive">
        <CircleAlert className="size-3.5 shrink-0" aria-hidden />
        {can("manageProfiles")
          ? "Add an agent in Settings first."
          : "No agent can run here. Ask an admin to add one."}
      </p>
    ) : null;
  const how = [
    runtimeModeLabel[agent.runtimeMode],
    `${duration(agent.maxMinutes * 60_000)} at most`,
    agent.model || harnessLabel[agent.harness],
  ].join(" · ");
  const held = agent.problem ?? agent.wait?.text;
  const Icon = agent.problem ? CircleAlert : agent.wait ? Clock : Play;
  return (
    <div role="status" className="space-y-1 px-1 text-xs">
      <p className="text-muted-foreground">{how}</p>
      <p
        className={cn(
          "flex items-start gap-1.5",
          agent.problem ? "text-destructive" : agent.wait ? "text-warning" : "text-success",
        )}
      >
        <Icon className="mt-0.5 size-3 shrink-0" aria-hidden />
        {held ?? "Starts now"}
      </p>
    </div>
  );
}
