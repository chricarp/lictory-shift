import { useEffect, useRef, type MouseEvent } from "react";

const SETTLED = 700;
/** Whether what stands at `place` has been there long enough for a person to have aimed at it. */
export function createSteady(start: number) {
  let since = start;
  let last: readonly [number, number] | null = null;
  let scrolled = -Infinity;
  return {
    /** The person moves it on purpose, so that does not count. */
    scrolled: (now: number) => void (scrolled = now),
    see(place: readonly [number, number], now: number) {
      const moved = last && Math.abs(place[0] - last[0]) + Math.abs(place[1] - last[1]) > 4;
      if (moved && now - scrolled > 250) since = now;
      last = place;
    },
    settled: (now: number) => now - since >= SETTLED,
  };
}

/**
 * Guards buttons that decide something. On a page that updates itself, a card can arrive or move
 * under a finger that was already on its way down. `ignores` is true for such a press.
 */
export function useSteady<T extends HTMLElement>() {
  const box = useRef<T>(null);
  const steady = useRef<ReturnType<typeof createSteady>>(undefined);
  const aimed = useRef(true);
  steady.current ??= createSteady(performance.now());
  const look = () => {
    const place = box.current?.getBoundingClientRect();
    if (place) steady.current!.see([place.x, place.y], performance.now());
  };
  useEffect(() => {
    const scrolled = () => steady.current!.scrolled(performance.now());
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    const timer = setInterval(look, 100);
    return () => {
      document.removeEventListener("scroll", scrolled, { capture: true });
      clearInterval(timer);
    };
  }, []);
  return {
    box,
    onPointerDownCapture: () => {
      look();
      aimed.current = steady.current!.settled(performance.now());
    },
    // A key press goes to what has the focus, wherever it moved.
    ignores: (event: MouseEvent) => event.detail > 0 && !aimed.current,
  };
}
