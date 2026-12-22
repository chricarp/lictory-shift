import type { Hub } from "../domain/core.ts";

/** Work done by the clock: schedules, reconciling with code hosts, cleaning up. Each takes its own rows and may run on several workers. */
export const periodic: { name: string; everyMs: number; run: (hub: Hub) => Promise<unknown> }[] =
  [];
