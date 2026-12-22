import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { CopyButton } from "./bits.tsx";
import { Failed, RowsLoading } from "./states.tsx";

/** A list from the server in a panel: loading, failed and empty come with it. */
export function Rows<T>({
  query,
  empty,
  children,
}: {
  query: Pick<UseQueryResult<readonly T[]>, "data" | "error" | "refetch">;
  empty: ReactNode;
  children: (item: T) => ReactNode;
}) {
  if (!query.data)
    return query.error ? (
      <Failed error={query.error} retry={query.refetch} />
    ) : (
      <RowsLoading rows={3} />
    );
  if (!query.data.length)
    return typeof empty === "string" ? (
      <p className="px-4 py-6 text-center text-muted-foreground">{empty}</p>
    ) : (
      empty
    );
  return <ul>{query.data.map(children)}</ul>;
}

export const Row = ({
  icon,
  title,
  meta,
  children,
  faded,
}: {
  icon?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  /** Chips and actions at the end. */
  children?: ReactNode;
  faded?: boolean;
}) => (
  <li className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2 last:border-0">
    {icon && <span className="shrink-0 text-muted-foreground [&>svg]:size-4">{icon}</span>}
    <div className={cn("min-w-28 flex-1", faded && "text-muted-foreground")}>
      <div className="truncate font-medium">{title}</div>
      {meta && <div className="text-xs leading-4 break-words text-muted-foreground">{meta}</div>}
    </div>
    {children && <div className="ml-auto flex shrink-0 items-center gap-2">{children}</div>}
  </li>
);

/** Text to paste somewhere else. */
export const CopyText = ({ text, label }: { text: string; label: string }) => (
  <div className="flex items-start gap-1 rounded-lg bg-code py-1.5 pr-1.5 pl-3 shadow-edge">
    <code className="min-w-0 flex-1 py-1 font-mono text-xs leading-5 break-all whitespace-pre-wrap">
      {text}
    </code>
    <CopyButton text={text} label={label} />
  </div>
);
export const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="truncate">{children}</dd>
  </div>
);
