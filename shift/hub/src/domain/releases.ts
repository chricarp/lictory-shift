import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ONLINE_SECONDS } from "@lictory/shift-contracts";
import { releaseFile } from "@lictory/shift-contracts/releases";
import { and, eq, notInArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { node } from "../db/schema.ts";
import type { Write } from "./core.ts";
import type { NodeRow } from "./leases.ts";

type Bundle = z.infer<typeof releaseFile> & { installer: string; file: Uint8Array<ArrayBuffer> };
const read = new Map<string, Bundle | null>();

/** The node this hub hands out, made by `deploy/node/bundle.ts`. Null: it was started without one. */
export function bundleIn(folder: string): Bundle | null {
  let found = read.get(folder);
  if (found === undefined) {
    found = existsSync(join(folder, "release.json"))
      ? {
          ...releaseFile.parse(JSON.parse(readFileSync(join(folder, "release.json"), "utf8"))),
          installer: readFileSync(join(folder, "install.sh"), "utf8"),
          file: readFileSync(join(folder, "node.tar.gz")),
        }
      : null;
    read.set(folder, found);
  }
  return found;
}

/** Idle machines go together. Then one busy machine at a time, until a live one reports failure. */
export async function offerUpdate(
  w: Write,
  release: { version: string; sha256: string } | null,
  row: NodeRow,
): Promise<{ version: string; sha256: string } | undefined> {
  const { machine } = row;
  if (!release || !machine.updates || machine.version === release.version) return;
  if (machine.updating || machine.updateFailed === release.version) return;
  await w.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`update:${row.poolId}`}))`);
  const pool = await w.tx
    .select({
      id: node.id,
      machine: node.machine,
      busy: sql<boolean>`exists(select 1 from attempt a where a.organization_id=${w.organizationId} and a.machine_id="machine"."id" and a.state in ('assigned','running','waiting'))`,
    })
    .from(node)
    .where(
      and(
        eq(node.organizationId, w.organizationId),
        eq(node.poolId, row.poolId),
        notInArray(node.state, ["quarantined", "removed"]),
        sql`${node.lastSeenAt} > now()-make_interval(secs=>${ONLINE_SECONDS})`,
      ),
    );
  const self = pool.find((n) => n.id === row.id);
  if (!self || pool.some((n) => n.machine.updateFailed === release.version)) return;
  if (
    self.busy &&
    pool.some(
      (n) =>
        n.machine.updating ||
        (!n.busy && n.machine.updates && n.machine.version !== release.version),
    )
  )
    return;
  await w.tx
    .update(node)
    .set({ machine: { ...machine, updating: release.version } })
    .where(and(eq(node.id, row.id), eq(node.organizationId, w.organizationId)));
  return { version: release.version, sha256: release.sha256 };
}
