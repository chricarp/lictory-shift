import type { JobDetail } from "@lictory/shift-contracts/api";
import { ArrowUp, CirclePlay, RotateCw, Square, SquareArrowOutUpRight } from "lucide-react";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../lib/api.ts";
import { refreshJob } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import { storage } from "../lib/store.ts";
import { Button } from "../ui/button.tsx";
import { Problem } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { takeStep } from "./steps.ts";
import { openWorkspace, waitsForPerson } from "./workspace.ts";

const touch = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;

/** Talks to the agent while it works, and sends it back to its branch after it finished. */
export function Composer({ job }: { job: JobDetail }) {
  const { me } = useMe();
  const key = `draft.${me?.person.id}.${job.id}`;
  const [text, setText] = useState(() => storage.read(key, "", "session"));
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const change = (value: string) => {
    setText(value);
    storage.write(key, value, "session");
  };
  useLayoutEffect(() => {
    const box = field.current;
    if (!box) return;
    box.style.height = "0";
    box.style.height = `${Math.min(box.scrollHeight, 220)}px`;
  }, [text]);

  const sendBack = job.steps.includes("followUp");
  const canWrite = sendBack || job.steps.includes("message");
  if (!canWrite) return <Ended job={job} />;
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy || !text.trim()) return;
    setBusy(true);
    const request = { param: { id: job.id }, json: { text } };
    const worked = await act(() =>
      sendBack
        ? api.jobs[":id"]["follow-ups"].$post(request)
        : api.jobs[":id"].messages.$post(request),
    );
    if (worked) change("");
    await refreshJob(job.id);
    setBusy(false);
    field.current?.focus();
  };
  return (
    <form
      onSubmit={submit}
      className="mx-auto w-full max-w-3xl px-4 pb-4 max-md:pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6"
    >
      <div className="rounded-xl bg-card shadow-edge transition-shadow focus-within:shadow-[inset_0_0_0_1px_var(--ring),0_0_0_3px_color-mix(in_srgb,var(--ring)_18%,transparent)]">
        <textarea
          ref={field}
          readOnly={busy}
          value={text}
          rows={1}
          aria-label={sendBack ? "Send the agent back" : "Message to the agent"}
          placeholder={sendBack ? "Send back with changes" : "Message the agent"}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing || e.shiftKey) return;
            if (touch && !e.metaKey && !e.ctrlKey) return;
            void submit(e);
          }}
          className="block w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-sm leading-6 outline-none! touch:text-base"
        />
        <div className="flex items-center gap-2 px-2 pb-2">
          {job.steps.includes("openWorkspace") && (
            <Button
              // In full where a person has to do something, and the same button in small elsewhere.
              variant={waitsForPerson(job) ? "secondary" : "ghost"}
              size={waitsForPerson(job) ? "sm" : "icon"}
              title="Files, terminal and conversation, in a new tab"
              onClick={() => openWorkspace(job.id)}
            >
              <SquareArrowOutUpRight aria-hidden />
              <span className={waitsForPerson(job) ? "" : "sr-only"}>Open workspace</span>
            </Button>
          )}
          <span className="min-w-0 flex-1 truncate pl-1.5 text-xs text-muted-foreground">
            {sendBack
              ? "Runs again on the same branch"
              : job.state === "queued" || job.state === "held"
                ? "Read when the job starts"
                : ""}
          </span>
          {job.steps.includes("interrupt") && !text.trim() && (
            <Button
              size="sm"
              onClick={() => takeStep(job.id, "interrupt")}
              title="Stop the current turn"
            >
              <Square aria-hidden className="fill-current" />
              Interrupt
            </Button>
          )}
          <Button
            type="submit"
            variant="solid"
            size="icon"
            aria-label={sendBack ? "Send back" : "Send"}
            title={sendBack ? "Send back" : "Send"}
            disabled={!text.trim()}
            busy={busy}
          >
            <ArrowUp aria-hidden />
          </Button>
        </div>
      </div>
    </form>
  );
}
function Ended({ job }: { job: JobDetail }) {
  const step = (["retry", "resume"] as const).find((s) => job.steps.includes(s));
  const words =
    job.authority === "lictory"
      ? "Lictory decides about this job."
      : job.change.state === "merged"
        ? "Merged. Start a new job for more."
        : null;
  if (!step && !words && !job.error) return null;
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-4 max-md:pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6">
      {job.error && (
        <Problem className="mb-3 rounded-xl px-4 py-3 tone [--tone:var(--destructive)]">
          {job.error}
        </Problem>
      )}
      <div className="flex items-center justify-center gap-3 text-muted-foreground">
        {step ? (
          <Button onClick={() => takeStep(job.id, step)}>
            {step === "retry" ? <RotateCw aria-hidden /> : <CirclePlay aria-hidden />}
            {step === "retry" ? "Try again" : "Resume"}
          </Button>
        ) : (
          words
        )}
      </div>
    </div>
  );
}
