import { CircleAlert, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { Failure, messageOf } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { Button } from "./button.tsx";

/** What went wrong, next to what caused it. */
export const Problem = ({ children, className }: { children: ReactNode; className?: string }) => (
  <p
    role="alert"
    className={cn("flex items-start gap-2 text-[0.8125rem] text-destructive", className)}
  >
    <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
    <span className="min-w-0 break-words">{children}</span>
  </p>
);

export function Empty({
  icon,
  title,
  children,
  action,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center px-4 py-14 text-center">
      {icon && (
        <span
          className="mb-3 grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground [&_svg]:size-5"
          aria-hidden
        >
          {icon}
        </span>
      )}
      <h2 className="text-sm font-medium">{title}</h2>
      {children && <div className="mt-1 leading-5 text-muted-foreground">{children}</div>}
      {action && <div className="mt-4 flex gap-2">{action}</div>}
    </div>
  );
}
export function Failed({ error, retry }: { error: unknown; retry?: () => unknown }) {
  const kind = error instanceof Failure ? error.kind : null;
  // Asking again changes neither.
  const final = kind === "not_found" || kind === "forbidden";
  return (
    <div role="alert">
      <Empty
        icon={<CircleAlert />}
        title={
          kind === "not_found"
            ? "Not found"
            : kind === "forbidden"
              ? "No access"
              : "This did not load"
        }
        action={
          retry && !final ? (
            <Button onClick={retry}>
              <RotateCw aria-hidden />
              Try again
            </Button>
          ) : undefined
        }
      >
        {messageOf(error)}
      </Empty>
    </div>
  );
}
const widths = ["w-3/5", "w-2/5", "w-1/2", "w-2/3", "w-1/3", "w-[45%]"];
export const RowsLoading = ({ rows = 5, label = "Loading" }: { rows?: number; label?: string }) => (
  <div role="status" aria-label={label}>
    {Array.from({ length: rows }, (_, i) => (
      <div key={i} className="flex h-11 items-center gap-3 border-b px-4 last:border-0" aria-hidden>
        <span className="skeleton size-3.5 shrink-0 rounded-full" />
        <span className="skeleton h-3 w-12 shrink-0" />
        <span className={cn("skeleton h-3", widths[i % widths.length])} />
      </div>
    ))}
  </div>
);
