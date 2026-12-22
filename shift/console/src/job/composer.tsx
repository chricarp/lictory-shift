import type { JobDetail } from "@lictory/shift-contracts/api";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, Bot, MessageSquare, Square, X } from "lucide-react";
import { useState, type FormEvent, type RefObject } from "react";
import { api, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { plural, visibleText } from "../lib/format.ts";
import { queries, refreshJob } from "../lib/queries.ts";
import { useStore, type Store } from "../lib/store.ts";
import { clearDraft, compose, isEmpty, settle, type Draft } from "../review/draft.ts";
import { Button, IconButton } from "../ui/button.tsx";
import { Select } from "../ui/select.tsx";
import { act, toast } from "../ui/toast.tsx";
import { takeStep } from "./steps.ts";

const touch = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
const MOST = 50_000;

export type Mode = "message" | "back" | "retry";
/** What a message does to the job now. Null: this person cannot send one. */
export const modeOf = (job: JobDetail): Mode | null =>
  job.steps.includes("followUp")
    ? "back"
    : job.steps.includes("message")
      ? "message"
      : job.steps.includes("retry")
        ? "retry"
        : null;

/** Talks to the agent while it works, and sends it back with everything collected in the review. */
export function Composer({
  job,
  mode,
  draft,
  field,
  onSent,
  showComments,
}: {
  job: JobDetail;
  mode: Mode;
  draft: Store<Draft>;
  field: RefObject<HTMLTextAreaElement | null>;
  onSent: () => void;
  showComments: () => void;
}) {
  const now = useStore(draft);
  const { text, quotes } = now;
  const comments = settle(now).comments.length;
  const [busy, setBusy] = useState(false);
  const [profileId, setProfileId] = useState<string | null>(null);
  const nothing = isEmpty(settle(now));

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || nothing) return;
    const message = compose(settle(draft.get()), job.change.headSha);
    if (message.length > MOST)
      return toast(
        `This is ${(message.length - MOST).toLocaleString("en")} characters too long. Send some comments first.`,
        true,
      );
    setBusy(true);
    const param = { id: job.id };
    const worked = await act(() =>
      mode === "back"
        ? read(api.jobs[":id"]["follow-ups"].$post({ param, json: { text: message } }))
        : mode === "retry"
          ? read(api.jobs[":id"].retry.$post({ param, json: { message, profileId } }))
          : read(api.jobs[":id"].messages.$post({ param, json: { text: message } })),
    );
    if (worked) {
      clearDraft(draft);
      onSent();
    }
    await refreshJob(job.id);
    setBusy(false);
    field.current?.focus();
  };
  const label = { back: "Send back", message: "Send", retry: "Try again" }[mode];
  return (
    <form
      onSubmit={submit}
      className={cn(
        "mx-auto w-full max-w-3xl px-4 pb-3 max-md:pb-[max(0.5rem,env(safe-area-inset-bottom))] md:px-6",
        // A phone with its keyboard open has room for one field.
        now.open && "max-md:hidden",
      )}
    >
      <div className="rounded-xl bg-card shadow-edge transition-shadow focus-within:shadow-[inset_0_0_0_1px_var(--ring),0_0_0_3px_color-mix(in_srgb,var(--ring)_18%,transparent)]">
        {(comments > 0 || quotes.length > 0) && (
          <ul aria-label="Goes along" className="flex flex-wrap gap-1.5 px-2.5 pt-2.5">
            {comments > 0 && (
              <li>
                <Button size="sm" onClick={showComments}>
                  <MessageSquare aria-hidden />
                  {plural(comments, "comment")}
                </Button>
              </li>
            )}
            {quotes.map((q) => (
              <li
                key={q.id}
                className="flex max-w-full min-w-0 items-center rounded-full bg-muted pl-3 text-xs shadow-edge"
              >
                <span className="truncate">{visibleText(q.title)}</span>
                <IconButton
                  label={`Remove: ${q.title}`}
                  onClick={() =>
                    draft.set((d) => ({ ...d, quotes: d.quotes.filter((o) => o.id !== q.id) }))
                  }
                >
                  <X aria-hidden />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end gap-1.5 p-1.5">
          <textarea
            ref={field}
            readOnly={busy}
            value={text}
            rows={1}
            aria-label={
              { back: "Send the agent back", message: "Message to the agent", retry: "Try again" }[
                mode
              ]
            }
            placeholder={
              {
                back: "What should change?",
                message: ["queued", "held"].includes(job.state)
                  ? "Read when the job starts"
                  : "Message the agent",
                retry: "What should be different this time?",
              }[mode]
            }
            onChange={(e) => {
              const value = e.target.value;
              draft.set((d) => ({ ...d, text: value }));
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing || e.shiftKey) return;
              // On glass, and where it starts a whole run, a line break is only a line break.
              if ((touch || mode !== "message") && !e.metaKey && !e.ctrlKey) return;
              void submit(e);
            }}
            className="field-sizing-content max-h-52 min-h-8 min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-sm leading-6 outline-none! touch:text-base"
          />
          {mode === "retry" && !nothing && (
            <OtherAgent job={job} value={profileId} onChange={setProfileId} />
          )}
          {job.steps.includes("interrupt") && (
            <Button
              onClick={() => takeStep(job.id, "interrupt")}
              title="Stops what the agent does now. The job stays open."
              className="px-3"
            >
              <Square aria-hidden className="fill-current" />
              <span className="max-sm:sr-only">Interrupt</span>
            </Button>
          )}
          <Button
            type="submit"
            variant="solid"
            disabled={nothing}
            busy={busy}
            className="px-3"
            title={mode === "message" ? undefined : `${label} (Ctrl or ⌘ + Enter)`}
          >
            <ArrowUp aria-hidden />
            {label}
          </Button>
        </div>
      </div>
    </form>
  );
}

function OtherAgent({
  job,
  value,
  onChange,
}: {
  job: JobDetail;
  value: string | null;
  onChange: (id: string) => void;
}) {
  const { data } = useQuery(queries.profiles(false, job.projectId));
  return (
    <Select
      look="quiet"
      label="Agent"
      value={value ?? job.profile?.id ?? null}
      onChange={onChange}
      options={(data ?? []).map((p) => ({
        value: p.id,
        label: p.name,
        ...((p.problem ?? p.wait?.text) && { note: p.problem ?? p.wait!.text }),
        icon: <Bot aria-hidden />,
        disabled: Boolean(p.problem),
      }))}
    />
  );
}
