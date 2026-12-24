import {
  codingToolIds,
  codingTools,
  modelProviders,
  pastGateway,
  providerFacts,
  type CodingTool,
  type ModelProvider,
} from "@lictory/shift-contracts/profiles";
import { ChevronRight } from "lucide-react";
import { useId } from "react";
import { Dialog } from "../ui/dialog.tsx";

/** What can be connected. A plan and a token belong to one coding tool, a key to all that speak its API. */
export type Choice = { provider: ModelProvider; codingTool: CodingTool | null };

export const nameOf = ({ provider, codingTool }: Choice): string => {
  const tool = codingTool && codingTools[codingTool];
  return (
    (provider === "plan"
      ? tool?.plan?.label
      : provider === "tool-token"
        ? tool?.token?.label
        : null) ?? providerFacts[provider].label
  );
};
/** The coding tools that can use it. */
export function worksIn({ provider, codingTool }: Choice): string {
  const wires: readonly string[] = providerFacts[provider].wires;
  const ids = codingTool
    ? [codingTool]
    : codingToolIds.filter((id) => codingTools[id].wires.some((w) => wires.includes(w)));
  return ids.length === codingToolIds.length
    ? "Every coding tool"
    : ids.map((id) => codingTools[id].label).join(", ");
}

const plans = codingToolIds
  .filter((id) => codingTools[id].plan)
  .map((codingTool): Choice => ({ provider: "plan", codingTool }));
const secrets: Choice[] = [
  ...modelProviders
    .filter((provider) => !pastGateway(provider))
    .map((provider) => ({ provider, codingTool: null })),
  ...codingToolIds
    .filter((id) => codingTools[id].token)
    .map((codingTool) => ({ provider: "tool-token" as const, codingTool })),
];

/** Every way to a model, in one list. */
export const Providers = ({
  onChoose,
  onClose,
}: {
  onChoose: (choice: Choice) => void;
  onClose: () => void;
}) => (
  <Dialog open onClose={onClose} title="Connect a model" width="max-w-xl">
    <div className="space-y-5">
      <Group title="Plans" note="Signed in on each machine" all={plans} onChoose={onChoose} />
      <Group title="Keys" note="Entered once for every machine" all={secrets} onChoose={onChoose} />
    </div>
  </Dialog>
);

function Group({
  title,
  note,
  all,
  onChoose,
}: {
  title: string;
  note: string;
  all: readonly Choice[];
  onChoose: (choice: Choice) => void;
}) {
  const heading = useId();
  return (
    <section aria-labelledby={heading}>
      <h3 id={heading} className="mb-1.5 text-xs font-medium">
        {title}
        <span className="font-normal text-muted-foreground"> · {note}</span>
      </h3>
      <ul className="divide-y overflow-hidden rounded-lg shadow-edge">
        {all.map((choice) => (
          <li key={nameOf(choice)}>
            <button
              type="button"
              onClick={() => onChoose(choice)}
              className="flex min-h-9 w-full items-center gap-3 px-3 py-1.5 text-left -outline-offset-2 hover:bg-muted touch:min-h-11"
            >
              <span className="shrink-0">{nameOf(choice)}</span>
              <span className="min-w-0 flex-1 text-right text-xs leading-4 text-muted-foreground">
                {worksIn(choice)}
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
