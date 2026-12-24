import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog as Base } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "../lib/cn.ts";
import { messageOf } from "../lib/api.ts";
import { Button, buttonClass } from "./button.tsx";
import { Problem } from "./states.tsx";

/** What had the focus, newest last. */
const trail: HTMLElement[] = [];
globalThis.document?.addEventListener("focusin", ({ target }) => {
  if (target instanceof HTMLElement && trail.push(target) > 30) trail.shift();
});
/** Closing gives focus back to where it came from, also when the caller stops rendering the dialog. */
function useReturnFocus(open: boolean) {
  useEffect(() => {
    if (!open) return;
    return () => {
      setTimeout(() => {
        // A dialog below this one still covers the page, so the focus stays in it.
        const below = [
          ...document.querySelectorAll<HTMLElement>(
            "[role=dialog][data-open], [role=alertdialog][data-open]",
          ),
        ].at(-1);
        const place = below ?? document.getElementById("root")!;
        if (document.activeElement !== document.body && place.contains(document.activeElement))
          return;
        // What opened it may be gone, such as the row it removed.
        (
          trail.findLast((e) => e.isConnected && place.contains(e) && !e.matches(":disabled")) ??
          place.querySelector<HTMLElement>(below ? "button, a[href], input" : "#main h1")
        )?.focus();
      }, 50);
    };
  }, [open]);
}

const backdrop =
  "fixed inset-0 z-40 bg-black/35 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-black/60";
/** A card near the top; on a phone, a sheet from the bottom edge, where the thumb is. */
const panel = (width: string) =>
  cn(
    "fixed inset-x-0 top-[9vh] z-50 mx-auto flex max-h-[calc(100dvh-9vh-1rem)] w-[calc(100%-2rem)] flex-col overflow-hidden rounded-xl bg-popover shadow-panel outline-none transition-[opacity,scale,translate] duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 sm:data-ending-style:scale-98 sm:data-starting-style:scale-98 max-sm:top-auto max-sm:bottom-0 max-sm:max-h-[92dvh] max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:pb-[env(safe-area-inset-bottom)] max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4",
    width,
  );

export function Dialog({
  open,
  onClose,
  title,
  hideTitle = false,
  children,
  footer,
  width = "max-w-lg",
  initialFocus,
  guarded = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  hideTitle?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  /** A click beside it does not close it: it holds something that is shown only once. */
  guarded?: boolean;
}) {
  useReturnFocus(open);
  const body = useRef<HTMLDivElement>(null);
  // The first field, not the close button above it. A field that took the focus itself keeps it.
  const first = (how: string) => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && body.current?.contains(active)) return active;
    if (how === "touch") return true;
    return body.current?.querySelector<HTMLElement>("input, textarea, button, a[href]") ?? true;
  };
  return (
    <Base.Root
      open={open}
      onOpenChange={(next) => !next && onClose()}
      disablePointerDismissal={guarded}
    >
      <Base.Portal>
        <Base.Backdrop className={backdrop} />
        <Base.Popup className={panel(width)} initialFocus={initialFocus ?? first}>
          {hideTitle ? (
            <Base.Title className="sr-only">{title}</Base.Title>
          ) : (
            <div className="flex shrink-0 items-center gap-3 px-5 pt-4 pb-3">
              <Base.Title className="min-w-0 flex-1 truncate text-sm font-semibold">
                {title}
              </Base.Title>
              <Base.Close aria-label="Close" className={buttonClass("ghost", "icon", "-mr-1.5")}>
                <X aria-hidden />
              </Base.Close>
            </div>
          )}
          <div
            ref={body}
            className={cn("min-h-0 flex-1 scroll-pb-20 overflow-y-auto", !hideTitle && "px-5 pb-5")}
          >
            {children}
          </div>
          {footer && (
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
              {footer}
            </div>
          )}
        </Base.Popup>
      </Base.Portal>
    </Base.Root>
  );
}

/** The buttons that end a form, with what went wrong. They stay in view while a long form scrolls. */
export function DialogActions({
  problem = null,
  children,
}: {
  problem?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="sticky -bottom-5 z-10 -mx-5 -mb-5 space-y-3 border-t bg-popover px-5 py-3">
      {problem && <Problem>{problem}</Problem>}
      <div className="flex justify-end gap-2">{children}</div>
    </div>
  );
}

/** Asks before something that cannot simply be undone. `typed`: a word to write first. */
export function Confirm({
  open,
  onClose,
  title,
  children,
  action,
  run,
  variant = "danger",
  typed,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children?: ReactNode;
  action: string;
  run: () => Promise<unknown>;
  variant?: "danger" | "primary" | "decide";
  typed?: string;
}) {
  useReturnFocus(open);
  const cancel = useRef<HTMLButtonElement>(null);
  const [word, setWord] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const close = () => {
    setWord("");
    setProblem(null);
    onClose();
  };
  const go = async () => {
    setProblem(null);
    try {
      await run();
      close();
    } catch (error) {
      setProblem(messageOf(error));
    }
  };
  const ready = !typed || word.trim().toLowerCase() === typed.toLowerCase();
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => !next && close()}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className={backdrop} />
        <AlertDialog.Popup
          className={panel("max-w-md")}
          // Not a link in the text, which would lead away.
          initialFocus={typed ? true : cancel}
        >
          <div className="space-y-2 px-5 pt-4 pb-5">
            <AlertDialog.Title className="text-sm font-semibold">{title}</AlertDialog.Title>
            {children && (
              <AlertDialog.Description
                render={<div />}
                className="text-[0.8125rem] leading-5 text-muted-foreground"
              >
                {children}
              </AlertDialog.Description>
            )}
            {typed && (
              <label className="block pt-2 text-xs font-medium">
                Type “{typed}” to continue
                <input
                  className="field mt-1.5 h-9"
                  value={word}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  onChange={(e) => setWord(e.target.value)}
                />
              </label>
            )}
            {problem && <Problem className="pt-2">{problem}</Problem>}
          </div>
          <div className="flex justify-end gap-2 border-t px-5 py-3">
            <AlertDialog.Close ref={cancel} className={buttonClass("secondary")}>
              Cancel
            </AlertDialog.Close>
            <Button variant={variant} disabled={!ready} onClick={go}>
              {action}
            </Button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
