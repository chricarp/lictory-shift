import { useLayoutEffect, type RefObject } from "react";

// Where somebody is in the lists of Work. A job opened and left again, or a row that goes away
// under the focus, does not send them back to the top.

type Place = { key: string; rows: string[]; at: number; top: number; focus: boolean };
/** For a job somebody opened from Work, until they are back. */
let left: Place | null = null;

/** The same row, or the one that took its place. */
export function nearest(rows: readonly string[], at: number, now: readonly string[]) {
  const order = [...rows.slice(at), ...rows.slice(0, at).toReversed()];
  return now.indexOf(order.find((r) => now.includes(r)) ?? "");
}

/** A row that just got the focus on its own. A key pressed twice must not reach it. */
const REST = 700;
let arrived = -Infinity;
export const arrive = () => void (arrived = performance.now());
export const resting = () => performance.now() - arrived < REST;

const rowsIn = (box: Element) => [...box.querySelectorAll<HTMLElement>("[data-row]")];
/** With its group: a job that was decided stands further down again, and is no place to go on. */
const nameOf = (row: HTMLElement) =>
  `${row.closest("section")?.getAttribute("aria-labelledby")} ${row.getAttribute("href")}`;
function scrollerOf(element: HTMLElement) {
  let up = element.parentElement;
  while (
    up &&
    !(up.scrollHeight > up.clientHeight && /auto|scroll/.test(getComputedStyle(up).overflowY))
  )
    up = up.parentElement;
  return up;
}

export function usePlace(box: RefObject<HTMLElement | null>, key: string) {
  useLayoutEffect(() => {
    const main = box.current!;
    /** The row that has the focus, or was pressed last. */
    let row: HTMLElement | null = null;
    let name = "";
    let names: string[] = [];
    const note = ({ target }: Event) => {
      const all = rowsIn(main);
      row = all.find((r) => (r.closest("li") ?? r).contains(target as Node)) ?? null;
      name = row ? nameOf(row) : "";
      names = all.map(nameOf);
    };
    const settle = () => {
      const all = rowsIn(main);
      if (!all.length) return;
      const now = all.map(nameOf);
      if (left?.key === key) {
        const { rows, at, top, focus } = left;
        const back = all[nearest(rows, at, now)];
        left = null;
        if (!back) return;
        scrollerOf(back)?.scrollBy(0, back.getBoundingClientRect().top - top);
        if (!focus) return;
        back.focus({ preventScroll: true });
        back.scrollIntoView({ block: "nearest" });
      } else if (row?.isConnected) names = now;
      else if (row && document.activeElement === document.body) {
        row = null;
        arrive();
        all[nearest(names, names.indexOf(name), now)]?.focus();
      }
    };
    const watch = new MutationObserver(settle);
    watch.observe(main, { childList: true, subtree: true });
    main.addEventListener("focusin", note);
    document.addEventListener("pointerdown", note);
    settle();
    return () => {
      watch.disconnect();
      document.removeEventListener("pointerdown", note);
      if (!location.pathname.startsWith("/jobs/")) return;
      const all = rowsIn(main);
      const opened = row?.isConnected ? row : null;
      const seen = opened ?? all.find((r) => r.getBoundingClientRect().top > 0);
      left = seen
        ? {
            key,
            rows: all.map(nameOf),
            at: all.indexOf(seen),
            top: seen.getBoundingClientRect().top,
            focus: seen === opened,
          }
        : null;
    };
  }, [box, key]);
}
