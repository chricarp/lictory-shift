import { lookForVersions } from "../domain/agent-versions.ts";
import { recoverCalls } from "../domain/budgets.ts";
import { scanNotifications } from "../domain/notify.ts";
import { deliverAudit } from "../auth/audit.ts";
import { checkConnections } from "../domain/checks.ts";
import { cleanUp, expireDetails } from "../domain/retention.ts";
import { runSchedules } from "../domain/schedules.ts";
import { collectCheckpoints, pollHosts } from "../hosts/effects.ts";
import type { Hub } from "../domain/core.ts";

/** Work done by the clock: schedules, reconciling with code hosts, cleaning up. Each takes its own rows and may run on several workers. */
export const periodic: { name: string; everyMs: number; run: (hub: Hub) => Promise<unknown> }[] = [
  { name: "model calls", everyMs: 30000, run: recoverCalls },
  { name: "schedules", everyMs: 15000, run: runSchedules },
  { name: "hosts", everyMs: 120000, run: pollHosts },
  { name: "connections", everyMs: 60000, run: checkConnections },
  { name: "agent versions", everyMs: 15000, run: lookForVersions },
  { name: "audit", everyMs: 5000, run: deliverAudit },
  { name: "notifications", everyMs: 5000, run: scanNotifications },
  { name: "retention", everyMs: 3600000, run: expireDetails },
  { name: "clean-up", everyMs: 3600000, run: cleanUp },
  { name: "checkpoints", everyMs: 3600000, run: collectCheckpoints },
];
