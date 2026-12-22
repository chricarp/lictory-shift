import type { RequestView } from "@lictory/shift-contracts/api";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { refreshJob, useProjects } from "../lib/queries.ts";
import { Button } from "../ui/button.tsx";
import { act } from "../ui/toast.tsx";

const refuses = /\b(deny|denied|decline|reject|refuse|cancel|abort|no)\b/i;
const lasting = /\b(always|session|forever|permanent|remember)\b/i;
const wordsOf = (o: RequestView["options"][number]) =>
  `${o.id.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ")} ${o.label}`;
/** The ways to approve that the agent offers, a yes for this once first. */
const waysToApprove = (request: RequestView) =>
  request.kind === "permission"
    ? request.options
        .filter((o) => !refuses.test(wordsOf(o)))
        .toSorted((a, b) => Number(lasting.test(wordsOf(a))) - Number(lasting.test(wordsOf(b))))
    : [];
const actionText = (action: unknown): string | null => {
  if (action === null || action === undefined) return null;
  if (typeof action === "string") return action;
  const { command } = action as { command?: unknown };
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.join(" ");
  return JSON.stringify(action, null, 2);
};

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
  const ways = waysToApprove(request);
  const action = actionText(request.action);
  const code = [question ? null : request.detail, action]
    .filter((part, i, all): part is string => Boolean(part) && all.indexOf(part) === i)
    .join("\n\n");
  const answer = (decision: "approve" | "deny" | "answer", optionId: string | null) => async () => {
    const worked = await act(() =>
      api.requests[":id"].answer.$post({
        param: { id: request.id },
        json: {
          decision,
          optionId,
          text: text.trim() || null,
        },
      }),
    );
    // Also when it was refused: someone else may have answered first.
    await refreshJob(request.jobId);
    if (worked) setText("");
  };
  const allowed = may(request.projectId, "answerRequest");
  const choices = question ? request.options : [];
  return (
    <div className={cn("space-y-3", className)}>
      {question && request.detail && (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{request.detail}</p>
      )}
      {code && (
        <pre
          tabIndex={0}
          aria-label="Details"
          className="max-h-52 overflow-auto rounded-md bg-code px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap break-words shadow-edge"
        >
          {code}
        </pre>
      )}
      {ready && !allowed ? (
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
                    onChange={() => setOption(o.id)}
                  />
                  {o.label}
                </label>
              ))}
            </div>
          )}
          {question && (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              aria-label={choices.length ? "Or write an answer" : "Answer"}
              placeholder={choices.length ? "Or write an answer" : "Answer"}
              rows={choices.length ? 1 : 2}
              className="field block resize-y py-1.5 leading-5"
            />
          )}
          <div className="flex flex-wrap gap-2">
            {question ? (
              <Button
                variant="solid"
                size="sm"
                disabled={!option && !text.trim()}
                onClick={answer("answer", option)}
              >
                Send answer
              </Button>
            ) : (
              <>
                {ways.length > 1 ? (
                  ways.map((way, i) => (
                    <Button
                      key={way.id}
                      size="sm"
                      variant={i ? "secondary" : "solid"}
                      onClick={answer("approve", way.id)}
                    >
                      {way.label}
                    </Button>
                  ))
                ) : (
                  <Button variant="solid" size="sm" onClick={answer("approve", null)}>
                    Approve
                  </Button>
                )}
                <Button size="sm" onClick={answer("deny", null)}>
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
