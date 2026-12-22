import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Box,
  Equal,
  GitBranch,
  Plus,
  SquareTerminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { api, messageOf, read } from "../lib/api.ts";
import { client, queries, useProjects } from "../lib/queries.ts";
import { harnessLabel } from "../lib/labels.ts";
import { useMe } from "../lib/session.ts";
import { storage } from "../lib/store.ts";
import { newJob } from "../shell/new-job-state.ts";
import { Kbd } from "../ui/bits.tsx";
import { Button, buttonClass, IconButton } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { Select } from "../ui/select.tsx";
import { Problem } from "../ui/states.tsx";
import { toast } from "../ui/toast.tsx";

type Draft = { title: string; task: string; branch: string; projectId?: string };
type Choices = {
  projectId: string | null;
  /** By project, because a profile or branch that fits one seldom fits another. */
  profiles: Record<string, string>;
  priority: "urgent" | "normal" | "low";
  interactive: boolean;
};
const empty: Draft = { title: "", task: "", branch: "" };

/** The first line says what the job is about, unless the person writes a title. */
const titleFrom = (task: string) => {
  const line = task
    .trim()
    .split("\n")[0]!
    .replace(/^[#>*\-\s]+/, "")
    .trim();
  return line.length > 80 ? `${line.slice(0, 79).replace(/\s+\S*$/, "")}…` : line;
};

export default function NewJob() {
  const navigate = useNavigate();
  const { me } = useMe();
  const key = `${me?.organization.id}.${me?.person.id}`;
  const draftKey = "job.draft." + key;
  const choicesKey = "job.choices." + key;
  const projects = useProjects();
  const { startable } = projects;
  const [draft, setDraft] = useState(() => {
    const written = storage.read<Draft>(draftKey, empty);
    const saved = { ...written, task: written.task || (newJob.get()?.task ?? "") };
    const asked = newJob.get()?.projectId;
    return asked && asked !== saved.projectId ? { ...saved, projectId: asked, branch: "" } : saved;
  });
  const [choices, setChoices] = useState(() =>
    storage.read<Choices>(choicesKey, {
      projectId: null,
      profiles: {},
      priority: "normal",
      interactive: false,
    }),
  );
  /** Other agents that do the same task beside it, for a person to choose from. */
  const [also, setAlso] = useState<readonly string[]>([]);
  const { projectId: selected, branch } = draft;
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const task = useRef<HTMLTextAreaElement>(null);
  // One key per draft: a start whose answer was lost and is sent again never makes a second job.
  const attempt = useRef<{ body: string; key: string } | null>(null);

  const project = selected
    ? startable.find((p) => p.id === selected)
    : (startable.find((p) => p.id === choices.projectId) ?? startable[0]);
  const { data: profiles } = useQuery(queries.profiles(false, project?.id));
  const usable = profiles?.filter((p) => !p.problem) ?? [];
  const remembered = project && choices.profiles[project.id];
  const profileId =
    profiles?.find((p) => p.id === remembered)?.id ??
    usable.find((p) => p.id === project?.defaultProfileId)?.id ??
    (usable.length === 1 ? usable[0]!.id : null);

  const choice = profiles?.find((p) => p.id === profileId);
  useEffect(
    () => storage.write(draftKey, draft.title || draft.task ? draft : null),
    [draft, draftKey],
  );
  const updateDraft = (patch: Partial<Draft>) =>
    setDraft({ ...draft, ...(project && { projectId: project.id }), ...patch });
  const close = () => newJob.set(null);
  const choose = (patch: Partial<Choices>) => {
    const next = { ...choices, ...patch };
    setChoices(next);
    storage.write(choicesKey, next);
  };

  /** The pressed button may be gone afterwards, so the last agent takes the focus. */
  const compare = (pressed: HTMLElement, next: typeof also) => {
    const form = pressed.closest("form");
    flushSync(() => setAlso(next));
    form
      ?.querySelector<HTMLElement>(
        `[aria-label^="Agent${next.length ? ` ${next.length + 1}` : ""}:"]`,
      )
      ?.focus();
  };
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    if (selected && !project) return setProblem("Choose a project for this draft.");
    if (!project) return setProblem("You cannot start jobs in any project.");
    if (!draft.task.trim()) {
      setProblem("Say what the agent should do.");
      task.current?.focus();
      return;
    }
    if (!profileId || choice?.problem) return setProblem(choice?.problem ?? "Choose an agent.");
    const json = {
      projectId: project.id,
      title: draft.title.trim() || titleFrom(draft.task),
      task: draft.task.trim(),
      profileId,
      baseBranch: branch.trim() || null,
      priority: choices.priority,
      interactive: choices.interactive && !also.length,
      alsoProfileIds: [...also],
    };
    const body = JSON.stringify(json);
    if (attempt.current?.body !== body) attempt.current = { body, key: crypto.randomUUID() };
    setBusy(true);
    setProblem(null);
    try {
      const job = await read(
        api.jobs.$post({ json }, { headers: { "idempotency-key": attempt.current.key } }),
      );
      storage.write(draftKey, null);
      choose({ projectId: project.id });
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
            void submit();
          }
        }}
      >
        <div className="px-5 pt-4">
          <input
            readOnly={busy}
            value={draft.title}
            onChange={(e) => updateDraft({ title: e.target.value })}
            aria-label="Title, optional"
            placeholder={titleFrom(draft.task) || "Title"}
            maxLength={200}
            className="w-full rounded-sm bg-transparent py-1 text-base font-semibold outline-none!"
          />
          <textarea
            ref={task}
            readOnly={busy}
            value={draft.task}
            onChange={(e) => updateDraft({ task: e.target.value })}
            aria-label="Task"
            aria-invalid={problem && !draft.task.trim() ? true : undefined}
            placeholder="What should the agent do?"
            className="mt-1 block field-sizing-content max-h-[46dvh] min-h-36 w-full resize-none rounded-sm bg-transparent text-sm leading-6 outline-none! touch:text-base"
          />
          {!problem && (choice?.problem || choice?.wait) && (
            <p role="status" className="pb-2 text-sm">
              {choice.problem ?? choice.wait?.text}
            </p>
          )}
          {problem && <Problem className="pb-2">{problem}</Problem>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 px-4 pb-3">
          <Select
            disabled={busy}
            look="pill"
            label="Project"
            placeholder="Project"
            icon={<Box aria-hidden />}
            value={project?.id ?? null}
            onChange={(id) => {
              setDraft({ ...draft, projectId: id, branch: "" });
              setAlso([]);
            }}
            options={startable.map((p) => ({
              value: p.id,
              label: p.name,
              note: p.repository.fullName,
              icon: <Box aria-hidden />,
            }))}
          />
          <Select
            disabled={busy}
            look="pill"
            label="Agent"
            placeholder={profiles && !usable.length ? "No agent can run" : "Agent"}
            icon={<Bot aria-hidden />}
            value={profileId}
            onChange={(id) =>
              project && choose({ profiles: { ...choices.profiles, [project.id]: id } })
            }
            options={(profiles ?? []).map((p) => ({
              value: p.id,
              label: p.name,
              note:
                p.problem ??
                p.wait?.text ??
                [harnessLabel[p.harness], p.model].filter(Boolean).join(" · "),
              icon: <Bot aria-hidden />,
              disabled: Boolean(p.problem),
            }))}
          />
          {also.map((id, i) => (
            <span key={i} className="inline-flex items-center">
              <Select
                disabled={busy}
                look="pill"
                label={`Agent ${i + 2}`}
                value={id}
                onChange={(next) => setAlso(also.with(i, next))}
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
          {profileId && usable.length > 0 && also.length < 2 && (
            <Button
              size="sm"
              disabled={busy}
              title="Several agents do the task. You keep one result."
              className="px-2.5!"
              onClick={(e) => {
                const next = usable.find((p) => p.id !== profileId && !also.includes(p.id));
                compare(e.currentTarget, [...also, (next ?? usable[0]!).id]);
              }}
            >
              <Plus aria-hidden />
              {also.length ? "Another" : "Compare agents"}
            </Button>
          )}
          <label
            className={buttonClass(
              "secondary",
              "sm",
              "focus-within:shadow-[inset_0_0_0_1.5px_var(--ring)] px-2.5!",
            )}
          >
            <GitBranch aria-hidden />
            <span className="sr-only">Base branch</span>
            <input
              value={branch}
              readOnly={busy}
              onChange={(e) => updateDraft({ branch: e.target.value })}
              placeholder={project?.repository.defaultBranch ?? "main"}
              spellCheck={false}
              autoCapitalize="off"
              className="field-sizing-content max-w-40 min-w-10 bg-transparent font-normal outline-none! placeholder:text-foreground focus:placeholder:text-muted-foreground"
            />
          </label>
          <Select
            disabled={busy}
            look="pill"
            label="Priority"
            value={choices.priority}
            onChange={(priority) => choose({ priority })}
            options={[
              {
                value: "urgent",
                label: "Urgent",
                icon: <ArrowUp className="text-destructive" aria-hidden />,
              },
              { value: "normal", label: "Normal", icon: <Equal aria-hidden /> },
              { value: "low", label: "Low", icon: <ArrowDown aria-hidden /> },
            ]}
          />
          <Button
            size="sm"
            disabled={busy || also.length > 0}
            aria-pressed={choices.interactive && !also.length}
            title="Stays open until you finish it"
            className="px-2.5! aria-pressed:bg-ink aria-pressed:text-ink-foreground"
            onClick={() => choose({ interactive: !choices.interactive })}
          >
            <SquareTerminal aria-hidden />
            Interactive
          </Button>
        </div>
        <div className="flex items-center justify-end gap-2 border-t px-4 py-3">
          <Button variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            busy={busy}
            disabled={!choice || !!choice.problem}
          >
            {choice?.wait ? "Queue" : "Start"}
            {also.length > 0 && ` ${also.length + 1}`}
            <span className="touch:hidden" aria-hidden>
              <Kbd keys="mod+↵" />
            </span>
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
