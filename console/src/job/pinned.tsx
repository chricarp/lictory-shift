import type { RequestView } from "@lictory/shift-contracts/api";
import { visibleText } from "../lib/format.ts";
import { RequestAnswer } from "../work/request-card.tsx";

/** The oldest open request, always in reach. What was decided stays in the transcript. */
export function Pinned({
  requests,
  elsewhere,
}: {
  /** Lictory's people answer in Lictory. */
  elsewhere: boolean;
  requests: readonly RequestView[];
}) {
  const [first] = requests;
  if (!first) return null;
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-2 md:px-6">
      <section
        id="request"
        tabIndex={-1}
        aria-label={`Request: ${visibleText(first.title)}`}
        className="lamplit max-h-[70dvh] overflow-y-auto rounded-xl px-4 py-3 shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--warning)_55%,transparent)]"
      >
        <p className="mb-2 flex items-center gap-2.5 text-xs font-medium text-warning">
          <span className="lamp" aria-hidden />
          {first.kind === "question" ? "The agent asks" : "The agent asks for permission"}
          {requests.length > 1 && (
            <span className="ml-auto font-normal text-muted-foreground">
              1 of {requests.length}
            </span>
          )}
        </p>
        <RequestAnswer key={first.id} request={first} elsewhere={elsewhere} titled />
      </section>
    </div>
  );
}
