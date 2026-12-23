import type { RequestView } from "@lictory/shift-contracts/api";
import { FOR_JOB, requestedAction, sessionRule } from "@lictory/shift-contracts/requests";
import { useId, useState, type MouseEvent } from "react";
import { api } from "../lib/api.ts";
import { visibleText } from "../lib/format.ts";
import { cn } from "../lib/cn.ts";
import { refocus } from "../lib/focus.ts";
import { refreshJob, useProjects } from "../lib/queries.ts";
import { storage } from "../lib/store.ts";
import { Button } from "../ui/button.tsx";
import { useSteady } from "../ui/steady.ts";
import { act } from "../ui/toast.tsx";

// The engine passes on a decision ID, never the label: what is offered depends on nothing else.
export function once(options: RequestView["options"]) {
  return options.length ? options.find((o) => o.id === "accept" || o.id === "allow")?.id : null;
}

export const offersJob = sessionRule;

/** What the title above does not say yet: why, and the whole action when the title is only its start. */
export function details({ title, detail, action }: RequestView) {
  const asked = requestedAction(action);
  return {
    reason: detail && detail !== title && !asked?.startsWith(detail) ? detail : null,
    code: asked === title ? null : asked,
  };
}

/** The engine writes what an option means as a list below the reason: it belongs to the option. */
export function choicesOf(request: RequestView) {
  const about = new Map<string, string>();
  const reason = details(request)
    .reason?.split("\n")
    .filter((line) => {
      const option = request.options.find((o) => line.trim().startsWith(`- ${o.label}: `));
      if (option) about.set(option.id, line.trim().slice(option.label.length + 4));
      return !option;
    })
    .join("\n")
    .trim();
  return {
    reason: reason || null,
    options: request.options.map((o) => ({ ...o, about: about.get(o.id) ?? null })),
  };
}

const SHORT = 12;
/** Too long to take in at a glance, so that a harmful end cannot hide below a harmless start. */
export const isLong = (code: string) => code.split("\n").length > SHORT || code.length > 900;

/** Sends a person's answer once, unless what they pressed had just moved there. */
export function useAnswer<T extends HTMLElement>(request: RequestView) {
  const [busy, setBusy] = useState(false);
  const [missed, setMissed] = useState(false);
  const steady = useSteady<T>();
  /** Resolves true when it was taken. */
  const send = async (
    event: MouseEvent,
    decision: "approve" | "deny" | "answer",
    optionId: string | null,
    text = "",
  ): Promise<boolean> => {
    if (busy) return false;
    if (steady.ignores(event)) {
      setMissed(true);
      return false;
    }
    setMissed(false);
    setBusy(true);
    const worked = await act(
      () =>
        api.requests[":id"].answer.$post({
          param: { id: request.id },
          json: { decision, optionId, text: text.trim() || null },
        }),
      decision === "answer"
        ? "Answer sent"
        : decision === "deny"
          ? "Denied"
          : optionId === FOR_JOB
            ? "Allowed for this job"
            : "Allowed once",
    );
    // Also when it was refused: someone else may have answered first.
    await refreshJob(request.jobId);
    setBusy(false);
    return worked;
  };
  return { send, busy, missed, steady };
}
export const Moved = () => (
  // Over what is above: beside the buttons it would move them once more, and below the card cuts it off.
  <span
    role="status"
    className="popup pointer-events-none absolute right-0 bottom-full mb-1 px-2.5 py-1 text-xs whitespace-nowrap"
  >
    It just moved. Press again.
  </span>
);

/** What the agent asks, and the answer a person gives it. */
export function RequestAnswer({
  request,
  elsewhere = false,
  titled = false,
  className,
  onAnswered,
}: {
  request: RequestView;
  /** Only shown here: it is answered in Lictory. */
  elsewhere?: boolean;
  /** With what is asked. Absent: it stands above already. */
  titled?: boolean;
  className?: string;
  /** Where the person goes on. Absent: the page's heading, when nothing else has the focus. */
  onAnswered?: () => void;
}) {
  const { may, ready } = useProjects();
  const group = useId();
  const question = request.kind === "question";
  const [option, setOption] = useState<string | null>(null);
  const draft = `answer.${request.id}`;
  const [text, write] = useState(() => storage.read(draft, "", "session"));
  const setText = (value: string) => {
    write(value);
    storage.write(draft, value, "session");
  };
  const { send, busy, missed, steady } = useAnswer<HTMLDivElement>(request);
  const allow = once(request.options);
  const rule = offersJob(request.options);
  const code = titled ? requestedAction(request.action) : details(request).code;
  const { reason, options } = choicesOf(request);
  const [read, setRead] = useState(!code || question || !isLong(code));
  const answer =
    (decision: "approve" | "deny" | "answer", optionId: string | null) =>
    async (event: MouseEvent) => {
      if (!(await send(event, decision, optionId, text))) return;
      setText("");
      if (onAnswered) onAnswered();
      else refocus();
    };
  const allowed = may(request.projectId, "answerRequest");
  const choices = question ? options : [];
  return (
    <div
      ref={steady.box}
      onPointerDownCapture={steady.onPointerDownCapture}
      className={cn("space-y-3", className)}
    >
      {titled && !code?.startsWith(request.title.replace(/…$/, "")) && (
        <p className="font-medium whitespace-pre-wrap wrap-anywhere">
          {visibleText(request.title)}
        </p>
      )}
      {code && !question && (
        <pre
          tabIndex={0}
          aria-label="Asks to run"
          className={cn(
            "rounded-md bg-code px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere shadow-edge",
            read ? "max-h-[60dvh] overflow-auto" : "max-h-32 overflow-hidden",
          )}
        >
          {visibleText(code)}
        </pre>
      )}
      {reason && (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">
          {visibleText(reason)}
        </p>
      )}
      {!read && (
        <Button size="sm" onClick={() => setRead(true)}>
          Show all{" "}
          {code!.split("\n").length > SHORT ? `${code!.split("\n").length} lines` : "of it"}
        </Button>
      )}
      {!ready || elsewhere ? null : !allowed ? (
        <p className="text-muted-foreground">You cannot answer for this project.</p>
      ) : (
        <>
          {choices.length > 0 && (
            <div role="radiogroup" aria-label="Answer" className="space-y-1">
              {choices.map((o) => (
                <label
                  key={o.id}
                  className="flex min-h-8 items-center gap-2.5 rounded-md px-2.5 py-1 shadow-edge hover:bg-muted has-checked:bg-accent has-checked:shadow-edge-hover touch:min-h-10"
                >
                  <input
                    type="radio"
                    name={group}
                    className="size-3.5 accent-(--ink)"
                    checked={option === o.id}
                    disabled={busy}
                    onChange={() => {
                      setOption(o.id);
                      setText("");
                    }}
                  />
                  <span className="min-w-0 wrap-anywhere">
                    {visibleText(o.label)}
                    {o.about && (
                      <span className="block text-xs leading-4 text-muted-foreground">
                        {visibleText(o.about)}
                      </span>
                    )}
                  </span>
                </label>
              ))}
            </div>
          )}
          {question && (
            <textarea
              value={text}
              readOnly={busy}
              onChange={(e) => {
                setText(e.target.value);
                setOption(null);
              }}
              aria-label={choices.length ? "Or write an answer" : "Answer"}
              placeholder={choices.length ? "Or write an answer" : "Answer"}
              rows={choices.length ? 1 : 2}
              className="field block resize-y py-1.5 leading-5"
            />
          )}
          <div
            role="group"
            aria-label={visibleText(request.title)}
            className="relative flex flex-wrap gap-2"
          >
            {question ? (
              <Button
                variant="decide"
                size="sm"
                disabled={busy || (!option && !text.trim())}
                onClick={answer("answer", option)}
              >
                Send answer
              </Button>
            ) : (
              <>
                {allow === undefined && (
                  <span className="self-center text-xs text-muted-foreground">
                    No one-time permission available.
                  </span>
                )}
                {allow !== undefined && (
                  <Button
                    variant="decide"
                    size="sm"
                    disabled={busy || !read}
                    title={read ? undefined : "Show all of it first"}
                    onClick={answer("approve", allow)}
                  >
                    Allow once
                  </Button>
                )}
                <Button size="sm" disabled={busy} onClick={answer("deny", null)}>
                  Deny
                </Button>
                {rule && (
                  <Button
                    className="h-auto min-h-7 max-w-full py-1 whitespace-pre-wrap wrap-anywhere"
                    size="sm"
                    disabled={busy || !read}
                    onClick={answer("approve", FOR_JOB)}
                  >
                    Allow for this job · <code>{visibleText(rule)}</code>
                  </Button>
                )}
              </>
            )}
            {missed && <Moved />}
          </div>
        </>
      )}
    </div>
  );
}
