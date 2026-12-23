import { CircleAlert, CircleCheck, X } from "lucide-react";
import { createStore, useStore } from "../lib/store.ts";
import { Failure, messageOf } from "../lib/api.ts";
import { IconButton } from "./button.tsx";

type Item = { id: number; text: string; failed: boolean; unsure: boolean };
const said = createStore("");
export const items = createStore<readonly Item[]>([]);
let last = 0;
const drop = (id: number) => items.set((all) => all.filter((t) => t.id !== id));

/** Says what happened, on screen and to assistive technology. A failure stays until it is closed. */
export function toast(text: string, failed = false, unsure = false) {
  const id = ++last;
  items.set((all) =>
    [...all.filter((t) => t.text !== text), { id, text, failed, unsure }].slice(-2),
  );
  if (!failed) setTimeout(() => drop(id), 4000);
}
/** For assistive technology only: the screen shows it already. */
export const announce = (text: string) =>
  said.set((last) => (last === text ? `${text}\u00a0` : text));
/** Runs a person's act and says when it failed. Resolves true when it worked. */
export async function act(run: () => Promise<unknown>, done?: string): Promise<boolean> {
  try {
    await run();
    if (done) toast(done);
    return true;
  } catch (error) {
    toast(messageOf(error), true, error instanceof Failure && error.unsure);
    return false;
  }
}

export const copy = (text: string, done: string) =>
  navigator.clipboard.writeText(text).then(
    () => toast(done),
    () => toast("The browser did not allow copying.", true),
  );

/** What failed because the hub was away is no news once it is back. What may have happened is. */
export const clearFailures = () => items.set((all) => all.filter((t) => !t.failed || t.unsure));

/** In the frame, over nothing one presses next: beside the page, or on a phone over its header. */
export function Toasts() {
  const all = useStore(items);
  const quiet = useStore(said);
  return (
    <>
      <p role="status" className="sr-only">
        {quiet}
      </p>
      <div
        role="log"
        aria-label="Notices"
        aria-live="polite"
        className="pointer-events-none fixed right-3 left-14 top-[calc(0.25rem+env(safe-area-inset-top))] z-60 flex flex-col gap-2 md:right-auto md:top-auto md:bottom-16 md:left-2 md:w-54"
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
    </>
  );
}
