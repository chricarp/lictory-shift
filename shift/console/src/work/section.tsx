import type { ReactNode } from "react";

/** A group of Work. The heading takes the focus when somebody jumps to it. */
export const Section = ({
  id,
  title,
  mark,
  count,
  action,
  children,
}: {
  id: string;
  title: string;
  mark?: ReactNode;
  count?: number | string;
  /** Beside the heading, not in it: a filter for this list. */
  action?: ReactNode;
  children: ReactNode;
}) => (
  <section aria-labelledby={id} className="pt-3">
    <div className="sticky top-0 z-10 flex min-h-9 items-center border-b bg-background px-4 md:px-5">
      <h2
        id={id}
        tabIndex={-1}
        className="mr-auto flex items-center gap-2.5 font-semibold outline-none"
      >
        {mark}
        {title}
        {count !== undefined && (
          <span className="-ml-0.5 font-normal text-muted-foreground tabular-nums">{count}</span>
        )}
      </h2>
      {action}
    </div>
    {children}
  </section>
);
export function jump(id: string) {
  const heading = document.getElementById(id);
  heading?.closest("section")?.scrollIntoView({ block: "start" });
  heading?.focus({ preventScroll: true });
}
