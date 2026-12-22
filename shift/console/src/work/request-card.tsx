import type { RequestView } from "@lictory/shift-contracts/api";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { visibleText } from "../lib/format.ts";
import { cn } from "../lib/cn.ts";
import { refreshJob, useProjects } from "../lib/queries.ts";
import { Button } from "../ui/button.tsx";
import { act } from "../ui/toast.tsx";

// The engine passes on a decision ID, never the label. Persistent grants have no
// verifiable scope in RequestView, so offer only a one-time decision.
export function once(options: RequestView["options"]) {
  return options.length ? options.find((o) => o.id === "accept" || o.id === "allow")?.id : null;
}

/** What the agent asks, and the answer a person gives it. */
export function RequestAnswer({
  request,
  className,
}: {
  request: RequestView;
  className?: string;
}) {
  const { may, ready } = useProjects();
  const group = useId();
  const question = request.kind === "question";
  const [option, setOption] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const allow = once(request.options);
  const action =
    typeof request.action === "string"
      ? request.action
      : request.action == null
        ? null
        : JSON.stringify(request.action, null, 2);
  const command = request.action as { command?: unknown; cwd?: unknown } | null;
  const simple =
    command &&
    typeof command.command === "string" &&
    typeof command.cwd === "string" &&
    Object.keys(command).length === 2;
  const code = [
    question || request.detail === command?.command ? null : request.detail,
    simple ? `${command.command}\n\nDirectory: ${command.cwd}` : action,
  ]
    .filter((part, i, all): part is string => Boolean(part) && all.indexOf(part) === i)
    .join("\n\n");
  const answer = (decision: "approve" | "deny" | "answer", optionId: string | null) => async () => {
    if (busy) return;
    setBusy(true);
    const worked = await act(
      () =>
        api.requests[":id"].answer.$post({
          param: { id: request.id },
          json: {
            decision,
            optionId,
            text: text.trim() || null,
          },
        }),
      decision === "answer" ? "Answer sent" : decision === "approve" ? "Allowed once" : "Denied",
    );
    // Also when it was refused: someone else may have answered first.
    await refreshJob(request.jobId);
    setBusy(false);
    if (worked) {
      setText("");
      if (document.activeElement === document.body)
        document.querySelector<HTMLElement>("#main h1")?.focus({ preventScroll: true });
    }
  };
  const allowed = may(request.projectId, "answerRequest");
  const choices = question ? request.options : [];
  return (
    <div className={cn("space-y-3", className)}>
      {question && request.detail && (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">
          {visibleText(request.detail)}
        </p>
      )}
      {code && (
        <pre
          tabIndex={0}
          aria-label="Details"
          className="max-h-52 wrap-anywhere overflow-auto rounded-md bg-code px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap break-words shadow-edge"
        >
          {visibleText(code)}
        </pre>
      )}
      {!ready ? null : !allowed ? (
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
                  <span className="min-w-0 wrap-anywhere">{visibleText(o.label)}</span>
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
            className="flex flex-wrap gap-2"
          >
            {question ? (
              <Button
                variant="solid"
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
                    variant="solid"
                    size="sm"
                    disabled={busy}
                    onClick={answer("approve", allow)}
                  >
                    Allow once
                  </Button>
                )}
                <Button size="sm" disabled={busy} onClick={answer("deny", null)}>
                  Deny
                </Button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
