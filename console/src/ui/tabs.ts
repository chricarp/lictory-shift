import { cn } from "../lib/cn.ts";

/** A link of a row of tabs, on a line below them. */
export const tabClass = (here: boolean) =>
  cn(
    "focus-inset relative flex h-9 shrink-0 items-center rounded-md px-2 font-medium whitespace-nowrap touch:h-11",
    here
      ? "text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:bg-ink"
      : "text-muted-foreground hover:text-foreground",
  );
