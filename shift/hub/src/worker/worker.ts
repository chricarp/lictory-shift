import type { Hub } from "../domain/core.ts";
import { recoverLost } from "../domain/leases.ts";
import { hostEffects } from "../hosts/effects.ts";
import { lictoryEffects } from "../lictory/effects.ts";
import { drainOutbox, type Effects } from "./outbox.ts";
import { periodic } from "./periodic.ts";

const effects: Effects = { ...hostEffects, ...lictoryEffects };

/** Runs a task now, when woken, and at least every `everyMs`. A failure is logged and tried again. */
function repeat(name: string, everyMs: number, task: () => Promise<unknown>) {
  let stopped = false;
  let woken = false;
  let wake = () => {};
  const loop = (async () => {
    while (!stopped) {
      woken = false;
      await task().catch((error: Error) =>
        console.error(JSON.stringify({ level: "error", message: error.message, task: name })),
      );
      if (!woken && !stopped)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, everyMs);
          wake = () => (clearTimeout(timer), resolve());
        });
    }
  })();
  return { wake: () => ((woken = true), wake()), stop: () => ((stopped = true), wake(), loop) };
}

/** Several workers may run at once: rows are leased and every task is safe to repeat. */
export function startWorker(hub: Hub) {
  const recovery = repeat("recover", 5000, () => recoverLost(hub));
  const deliveries = repeat("outbox", 2000, async () => {
    while (await drainOutbox(hub, effects));
  });
  const others = periodic.map(({ name, everyMs, run }) => repeat(name, everyMs, () => run(hub)));
  const stopListening = hub.bus.subscribe((n) =>
    n.topic === "sweep" ? recovery.wake() : n.topic === "outbox" ? deliveries.wake() : undefined,
  );
  return async () => {
    stopListening();
    await Promise.all([recovery, deliveries, ...others].map((t) => t.stop()));
  };
}
