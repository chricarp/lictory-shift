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
