import type { RequestView } from "@lictory/shift-contracts/api";
import { Check, CircleAlert, X } from "lucide-react";
import { useState } from "react";
import { visibleText } from "../lib/format.ts";
import { requestKey, type Entry } from "../lib/transcript.ts";
import { IconButton } from "../ui/button.tsx";
import { RequestAnswer } from "../work/request-card.tsx";

/** The oldest open request, always in reach. Once answered, what was decided stays in its place. */
export function Pinned({
  requests,
  entries,
  elsewhere,
}: {
  /** Lictory's people answer in Lictory. */
  elsewhere: boolean;
  requests: readonly RequestView[];
  entries: readonly Entry[];
}) {
  const [last, setLast] = useState<RequestView | null>(null);
  const [first] = requests;
  if (first && first.id !== last?.id) setLast(first);
  const shown = first ?? last;
  if (!shown) return null;
  const key = requestKey(shown.generation, shown.externalId);
  const entry = entries.find((e) => e.kind === "request" && e.requestKey === key);
  const asked = entry?.kind === "request" ? entry : null;
  const answer = asked?.answer;
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-2 md:px-6">
      <section
        id="request"
        tabIndex={-1}
        aria-label={`Request: ${visibleText(shown.title)}`}
        className={
          first
            ? "max-h-[70dvh] overflow-y-auto rounded-xl bg-card px-4 py-3 shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--warning)_55%,transparent)]"
            : "rounded-xl px-4 py-2 shadow-edge"
        }
      >
        <div className="flex items-start gap-2.5">
          {first ? (
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          ) : (
            <Check className="mt-1.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            {first ? (
              <>
                <p className="font-medium whitespace-pre-wrap wrap-anywhere">
                  {visibleText(first.title)}
                </p>
                <RequestAnswer
                  key={first.id}
                  request={first}
                  elsewhere={elsewhere}
                  className="mt-2"
                />
              </>
            ) : (
              <p className="py-1 wrap-anywhere">
                {answer
                  ? `${{ approve: "Allowed", deny: "Denied" }[answer.decision] ?? "Answered"} by ${answer.by}: `
                  : "No longer open: "}
                <span className="text-muted-foreground">
                  {visibleText(answer?.words ?? asked?.code?.split("\n")[0] ?? shown.title)}
                </span>
              </p>
            )}
          </div>
          {first
            ? requests.length > 1 && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  1 of {requests.length}
                </span>
              )
            : null}
          {!first && (
            <IconButton label="Close" className="-mr-1.5" onClick={() => setLast(null)}>
              <X aria-hidden />
            </IconButton>
          )}
        </div>
      </section>
    </div>
  );
}
