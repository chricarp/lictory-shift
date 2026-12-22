import { useEffect, useRef } from "react";

/** Opens a page's "new" dialog when a link to it ends in #new, once `ready`. */
export function useNewOnArrival(open: () => void, ready = true): void {
  const run = useRef(open);
  run.current = open;
  useEffect(() => {
    if (!ready || location.hash !== "#new") return;
    history.replaceState(history.state, "", location.pathname + location.search);
    run.current();
  }, [ready]);
}
