import { useEffect, useRef } from "react";

export const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
export const modKey = mac ? "⌘" : "Ctrl";

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
const overlaid = () =>
  document.querySelector(
    '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"][data-popup]',
  ) !== null;

/**
 * Page-wide shortcuts: `mod+k`, `n`, `/`. Single letters stay quiet while someone types or a dialog
 * is open, so a screen reader's or speech user's stray key does nothing there.
 */
export function useShortcuts(
  shortcuts: Record<string, (() => void) | undefined>,
  /** Before the page around it, so that a letter can mean something else here. */
  { first = false } = {},
) {
  const latest = useRef(shortcuts);
  latest.current = shortcuts;
  useEffect(() => {
    const listen = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (!mod && (event.metaKey || event.ctrlKey)) return;
      const run = latest.current[`${mod ? "mod+" : ""}${event.key.toLowerCase()}`];
      if (!run || (!mod && (typing(event.target) || overlaid()))) return;
      event.preventDefault();
      run();
    };
    window.addEventListener("keydown", listen, first);
    return () => window.removeEventListener("keydown", listen, first);
  }, [first]);
}

/**
 * What is typed between a shortcut and the field it opens, which stands there a moment later. The
 * field gets it as soon as it has the focus.
 */
let held: (() => void) | undefined;
export function holdKeys(opens: boolean) {
  held?.();
  held = undefined;
  if (!opens) return;
  let text = "";
  const keep = (event: KeyboardEvent) => {
    if (event.isComposing || event.ctrlKey || event.metaKey || typing(event.target)) return;
    if (event.key === "Backspace") text = text.slice(0, -1);
    else if (event.key.length === 1) text += event.key;
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const hand = ({ target }: FocusEvent) => {
    if (!typing(target)) return;
    holdKeys(false);
    if (!text) return;
    const field = target as HTMLInputElement;
    field.setRangeText(text, field.selectionStart ?? 0, field.selectionEnd ?? 0, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  window.addEventListener("keydown", keep, true);
  document.addEventListener("focusin", hand);
  held = () => {
    window.removeEventListener("keydown", keep, true);
    document.removeEventListener("focusin", hand);
  };
}
