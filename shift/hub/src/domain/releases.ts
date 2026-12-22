import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { releaseFile } from "@lictory/shift-contracts/releases";
import { and, eq, ne, notInArray, or, sql } from "drizzle-orm";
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

/**
 * Tells a node to take the hub's version, one node of a pool at a time. The turn is written into what
 * the node says about itself and ends with its own next words, so there is no lock to be forgotten: a
 * node that stays dark or went back keeps the others on the version that works.
 */
export async function offerUpdate(
  w: Write,
  release: { version: string; sha256: string } | null,
  row: NodeRow,
): Promise<{ version: string; sha256: string } | undefined> {
  const { machine } = row;
  if (!release || !machine.updates || machine.version === release.version) return;
  if (machine.updating || machine.updateFailed === release.version) return;
  await w.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`update:${row.poolId}`}))`);
  const [busy] = await w.tx
    .select({ id: node.id })
    .from(node)
    .where(
      and(
        eq(node.organizationId, w.organizationId),
        eq(node.poolId, row.poolId),
        ne(node.id, row.id),
        notInArray(node.state, ["quarantined", "removed"]),
        or(
          sql`${node.machine}->>'updating' is not null`,
          sql`${node.machine}->>'updateFailed' = ${release.version}`,
        ),
      ),
    )
    .limit(1);
  if (busy) return;
  await w.tx
    .update(node)
    .set({ machine: { ...machine, updating: release.version } })
    .where(and(eq(node.id, row.id), eq(node.organizationId, w.organizationId)));
  return { version: release.version, sha256: release.sha256 };
}
