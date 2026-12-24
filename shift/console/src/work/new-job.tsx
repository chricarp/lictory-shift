import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ChevronDown, CircleAlert, Clock, Play } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { JobView } from "@lictory/shift-contracts/api";
import { AttachButton, AttachedFiles, takesFiles } from "../job/attach.tsx";
import { withFiles } from "../job/attached.ts";
import { api, messageOf, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { duration } from "../lib/format.ts";
import { codingToolLabel } from "../lib/labels.ts";
import { client, queries, useProjects } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { storage } from "../lib/store.ts";
import { newJob } from "../shell/new-job-state.ts";
import { Kbd } from "../ui/bits.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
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
import { SetUp, type Missing } from "./set-up.tsx";

/** What a person used last: the project, and by project the agent, which seldom fits another. */
type Used = { projectId: string | null; agents: Record<string, string> };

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
  const [used] = useState(() =>
    storage.read<Used>(`job.used.${key}`, { projectId: null, agents: {} }),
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
  const { files, pull } = draft;
  useEffect(() => storeDrafts(key, drafts), [key, drafts]);
  const update = (patch: Partial<Draft>) =>
    setDrafts((all) => write(all, projectId, { ...draftFor(all, projectId), ...patch }));
  /** Chosen here, by project. Remembered once a job starts with it. */
  const [chosen, setChosen] = useState(used.agents);
  const [options, setOptions] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState<Missing | null>(null);
  const task = useRef<HTMLTextAreaElement>(null);
  const optionsId = useId();

  const project = startable.find((p) => p.id === projectId);
  const { data: agents } = useQuery({
    ...queries.agents(false, project?.id),
    enabled: project !== undefined,
  });
  const usable = agents?.filter((p) => !p.problem) ?? [];
  const agent =
    agents?.find((p) => p.id === chosen[projectId ?? ""]) ??
    usable.find((p) => p.id === project?.defaultAgentId) ??
    (usable.length === 1 ? usable[0] : undefined);
  const close = () => newJob.set(null);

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
    if (!draft.task.trim() && !pull) {
      setProblem("Say what the agent should do.");
      task.current?.focus();
      return;
    }
    if (!project) return choose("a project", form);
    if (agent?.problem) return setProblem(agent.problem);
    if (!agent) return usable.length ? choose("an agent", form) : undefined;
    const json = {
      projectId: project.id,
      task: draft.task.trim(),
      agentId: agent.id,
      ...(pull ? { pull: Number(pull) } : { baseBranch: draft.branch.trim() || null }),
      interactive: draft.interactive,
    };
    const body = JSON.stringify([json, files.map((f) => [f.name, f.size, f.lastModified])]);
    const sent = draft.sent?.body === body ? draft.sent : { body, key: crypto.randomUUID() };
    // Written before it is sent: the page may be gone before the answer is there.
    storeDrafts(key, write(drafts, projectId, { ...draft, sent }));
    update({ sent });
    setBusy(true);
    setProblem(null);
    try {
      const job = await read(
        api.jobs.$post(
          {
            json: {
              ...json,
              ...(files.length && { files: await Promise.all(files.map(encoded)) }),
            },
          },
          { headers: { "idempotency-key": sent.key } },
        ),
      );
      storeDrafts(key, write(drafts, projectId, blank));
      const { id } = project;
      const agents = { ...used.agents, ...(chosen[id] && { [id]: chosen[id] }) };
      storage.write(`job.used.${key}`, { projectId: id, agents } satisfies Used);
      client.setQueryData(queries.job(job.id).queryKey, job);
      void client.invalidateQueries({ queryKey: ["jobs"] });
      close();
      toast(`${job.name} queued`);
      void navigate({ to: "/jobs/$jobId", params: { jobId: job.id } });
    } catch (error) {
      setProblem(messageOf(error));
      setBusy(false);
    }
  };
  const attach = (given: File[]) => {
    if (!busy) update(withFiles(draft, given));
  };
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
        {...takesFiles(attach)}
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
          aria-invalid={problem && !draft.task.trim() && !pull ? true : undefined}
          placeholder={pull ? "Repair it, or say what to do" : "What should the agent do?"}
          className="block field-sizing-content max-h-[46dvh] min-h-36 w-full resize-none bg-transparent px-5 pt-5 pb-3 text-[0.9375rem] leading-6 outline-none! touch:text-base"
        />
        {(files.length > 0 || Boolean(draft.missing?.length)) && (
          <ul aria-label="Goes along" className="flex flex-wrap gap-1.5 px-4 pb-3">
            <AttachedFiles draft={draft} change={(run) => update(run(draft))} />
          </ul>
        )}
        <div className="space-y-2.5 border-t px-5 py-3">
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            {startable.length === 1 && project ? (
              <strong className="font-medium">{project.name}</strong>
            ) : (
              <Select
                disabled={busy}
                look="pill"
                label="Project"
                placeholder="Choose a project"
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
                }))}
              />
            )}
            {project && (
              <>
                {" from "}
                {pull ? (
                  <strong className="font-medium">pull request #{pull}</strong>
                ) : (
                  <span className="font-mono text-xs wrap-anywhere">
                    {draft.branch.trim() || project.repository.defaultBranch}
                  </span>
                )}
                {" by "}
                {agents?.length === 1 && agent ? (
                  <strong className="font-medium">{agent.name}</strong>
                ) : (
                  <Select
                    disabled={busy}
                    look="pill"
                    label="Agent"
                    placeholder={agents && !usable.length ? "No agent can run" : "Choose an agent"}
                    value={agent?.id ?? null}
                    onChange={(id) => {
                      setChosen({ ...chosen, [project.id]: id });
                      setProblem(null);
                    }}
                    options={(agents ?? []).map((p) => ({
                      value: p.id,
                      label: p.name,
                      note: p.problem ?? p.wait?.text ?? (p.model || codingToolLabel[p.codingTool]),
                      disabled: Boolean(p.problem),
                    }))}
                  />
                )}
              </>
            )}
            {agent && (
              <span>
                {agent.runtimeMode === "full-access"
                  ? "on its own"
                  : "which asks before it runs commands"}
                , {duration(agent.maxMinutes * 60_000)} at most
                {draft.interactive && ", open until you finish it"}
              </span>
            )}
          </p>
          {project && agents && (
            <Begins agent={agent} agents={agents} setUp={(form) => setMissing({ form })} />
          )}
          {options && (
            <div id={optionsId} className="space-y-2.5 rounded-lg bg-muted px-3.5 py-3">
              <Option label="Base branch">
                {(id) => (
                  <TextInput
                    wiring={{ id, invalid: false }}
                    readOnly={busy}
                    disabled={Boolean(pull)}
                    value={pull ? "" : draft.branch}
                    onChange={(e) => update({ branch: e.target.value })}
                    placeholder={project?.repository.defaultBranch ?? "main"}
                    maxLength={250}
                    spellCheck={false}
                    autoCapitalize="off"
                    className="font-mono"
                  />
                )}
              </Option>
              <Option label="Pull request">
                {(id) => (
                  <TextInput
                    wiring={{ id, invalid: false }}
                    readOnly={busy}
                    value={pull}
                    onChange={(e) =>
                      update({ pull: e.target.value.replace(/^\D*0*|\D/g, "").slice(0, 9) })
                    }
                    placeholder="Number, to repair it on its own branch"
                    inputMode="numeric"
                    autoComplete="off"
                  />
                )}
              </Option>
              <Toggle
                label="Keep open"
                hint="Waits for your messages after each turn, until you finish it"
                checked={draft.interactive}
                onChange={(interactive) => update({ interactive })}
                disabled={busy}
              />
            </div>
          )}
          {problem && <Problem>{problem}</Problem>}
        </div>
        <div className="sticky bottom-0 flex items-center gap-2 border-t bg-popover px-4 py-3">
          <AttachButton take={attach} disabled={busy} />
          <Button
            variant="ghost"
            aria-expanded={options}
            aria-controls={options ? optionsId : undefined}
            onClick={() => setOptions(!options)}
          >
            Options
            <ChevronDown
              className={cn("transition-transform", options && "rotate-180")}
              aria-hidden
            />
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy}>
            {agent?.wait ? "Queue" : "Start"}
            <span className="touch:hidden" aria-hidden>
              <Kbd keys="mod+↵" />
            </span>
          </Button>
        </div>
      </form>
      {/* Outside the form: what it submits must not submit this one. */}
      <SetUp missing={missing} onClose={() => setMissing(null)} />
    </Dialog>
  );
}
/** The hub takes a job and its files in one request. */
const encoded = (file: File) =>
  new Promise<{ name: string; content: string }>((done, failed) => {
    const reader = new FileReader();
    reader.addEventListener("load", () =>
      done({ name: file.name.slice(-300), content: (reader.result as string).split(",")[1] ?? "" }),
    );
    reader.addEventListener("error", () =>
      failed(new Error(`${file.name} could not be read. Attach it again.`)),
    );
    reader.readAsDataURL(file);
  });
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

type Agent = Awaited<ReturnType<NonNullable<ReturnType<typeof queries.agents>["queryFn"]>>>[number];
/** Whether it can begin: what a person has to know before they walk away, and what they can do. */
function Begins({
  agent,
  agents,
  setUp,
}: {
  agent: Agent | undefined;
  agents: Agent[];
  setUp: (form: "model" | "machine") => void;
}) {
  const { can } = useMe();
  const none = agents.every((a) => a.problem);
  const { data: models } = useQuery({
    ...queries.models(),
    enabled: none && can("manageConnections"),
  });
  if (!agent && !none) return null;
  const problem = agent
    ? agent.problem
    : `No agent can run here.${can("manageAgents") ? "" : " Ask an admin to add one."}`;
  const Icon = problem ? CircleAlert : agent?.wait ? Clock : Play;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p
        role="status"
        className={cn(
          "flex items-start gap-1.5 text-xs",
          problem ? "text-destructive" : agent?.wait ? "text-muted-foreground" : "text-success",
        )}
      >
        <Icon className="mt-0.5 size-3 shrink-0" aria-hidden />
        {problem ?? agent?.wait?.text ?? "Starts now"}
      </p>
      {agent?.wait?.on === "machine" && can("manageFleet") && (
        <Button size="sm" onClick={() => setUp("machine")}>
          Add a machine
        </Button>
      )}
      {!agent &&
        can("manageAgents") &&
        (models && !models.some((m) => m.enabled) ? (
          <Button size="sm" onClick={() => setUp("model")}>
            Connect a model
          </Button>
        ) : (
          <Link
            to="/settings/$section"
            params={{ section: "agents" }}
            className={buttonClass("secondary", "sm")}
            onClick={() => newJob.set(null)}
          >
            Open agents
          </Link>
        ))}
    </div>
  );
}
