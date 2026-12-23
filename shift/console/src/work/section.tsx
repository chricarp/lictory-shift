import type { ReactNode } from "react";

/** A group of Work. The heading takes the focus when somebody jumps to it. */
export const Section = ({
  id,
  title,
  mark,
  count,
  children,
}: {
  id: string;
  title: string;
  mark?: ReactNode;
  count?: number | string;
  children: ReactNode;
}) => (
  <section aria-labelledby={id} className="pt-3">
    <h2
      id={id}
      tabIndex={-1}
      className="sticky top-0 z-10 flex h-9 items-center gap-2.5 border-b bg-background px-4 font-semibold outline-none md:px-5"
    >
      {mark}
      {title}
      {count !== undefined && (
        <span className="-ml-0.5 font-normal text-muted-foreground tabular-nums">{count}</span>
      )}
    </h2>
    {children}
  </section>
);
export function jump(id: string) {
  const heading = document.getElementById(id);
  heading?.closest("section")?.scrollIntoView({ block: "start" });
  heading?.focus({ preventScroll: true });
}
