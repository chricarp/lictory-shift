import { CircleAlert, CircleCheck, X } from "lucide-react";
import { createStore, useStore } from "../lib/store.ts";
import { messageOf } from "../lib/api.ts";
import { IconButton } from "./button.tsx";

type Item = { id: number; text: string; failed: boolean };
const items = createStore<readonly Item[]>([]);
let last = 0;
const drop = (id: number) => items.set((all) => all.filter((t) => t.id !== id));

/** Says what happened, on screen and to assistive technology. A failure stays until it is closed. */
export function toast(text: string, failed = false) {
  const id = ++last;
  items.set((all) => [...all.filter((t) => t.text !== text), { id, text, failed }].slice(-3));
  if (!failed) setTimeout(() => drop(id), 5000);
}
/** Runs a person's act and says when it failed. Resolves true when it worked. */
export async function act(run: () => Promise<unknown>, done?: string): Promise<boolean> {
  try {
    await run();
    if (done) toast(done);
    return true;
  } catch (error) {
    toast(messageOf(error), true);
    return false;
  }
}

export const copy = (text: string, done: string) =>
  navigator.clipboard.writeText(text).then(
    () => toast(done),
    () => toast("The browser did not allow copying.", true),
  );

export function Toasts() {
  const all = useStore(items);
  return (
    <div
      role="log"
      aria-label="Notices"
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-60 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2 max-md:bottom-[calc(4.25rem+env(safe-area-inset-bottom))] [body:has([data-unsaved])_&]:bottom-18 max-md:[body:has([data-unsaved])_&]:bottom-[calc(7.75rem+env(safe-area-inset-bottom))]"
    >
      {all.map(({ id, text, failed }) => (
        <div
          key={id}
          className="appear pointer-events-auto flex items-start gap-2.5 rounded-lg bg-popover py-2.5 pr-2 pl-3 shadow-panel"
        >
          {failed ? (
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
          ) : (
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
          )}
          <p className="min-w-0 flex-1 break-words">
            {failed && <span className="sr-only">Failed: </span>}
            {text}
          </p>
          <IconButton label="Dismiss" className="-my-1" onClick={() => drop(id)}>
            <X aria-hidden />
          </IconButton>
        </div>
      ))}
    </div>
  );
}
