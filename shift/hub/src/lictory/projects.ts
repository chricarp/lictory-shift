import { jobMachine, projectInput } from "@lictory/shift-contracts";
import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { connection, job, project, projectMember } from "../db/schema.ts";
import type { ProjectRow } from "../domain/access.ts";
import { newId, own, type Actor, type Hub, type Write } from "../domain/core.ts";
import { validateRepository } from "../hosts/credentials.ts";
import type { Config } from "./connections.ts";
import { nowhere } from "./git.ts";
import { address, allows, names } from "./repositories.ts";

type Of = { id: string } & Pick<Config, "repositories" | "connectedBy">;
/** A repository as Lictory writes it. */
export type Linked = { url: string; baseBranch: string | null };

/** `payments-api` becomes PA, `ledger` LEDG, and a number is added to what is taken. */
function freeKey(name: string, taken: ReadonlySet<string>) {
  const words = name.toUpperCase().match(/[A-Z][A-Z0-9]*/g) ?? ["LICTORY"];
  const letters = words.length > 1 ? words.map((s) => s[0]).join("") : words[0]!;
  const base = letters.slice(0, 4).padEnd(2, "X");
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : `${base}${n}`;
    if (!taken.has(key)) return key;
  }
}

/** The code host connection of Shift's own that reaches a repository. Who may use it is the caller's to ask. */
export async function hostFor(w: Write, { url }: Pick<Linked, "url">) {
  const key = address(url);
  if (!key) return null;
  const rows = await w.tx
    .select()
    .from(connection)
    .where(
      and(
        eq(connection.organizationId, w.organizationId),
        inArray(connection.kind, ["github", "gitlab"]),
        isNotNull(connection.secretId),
      ),
    );
  const found = rows.find((row) => {
    try {
      validateRepository(row, key.slice(key.indexOf("/") + 1), url);
      return true;
    } catch {
      return false;
    }
  });
  return found?.id ?? null;
}

/**
 * Makes the project of a repository, or of work without one. It is private: whoever is in this
 * organization is not in Lictory's. Whoever connected the two looks after it, besides the owners.
 */
export async function makeProject(
  hub: Hub,
  w: Write,
  link: Of,
  repo: Linked | null,
  by: Actor,
): Promise<ProjectRow> {
  const key = repo && address(repo.url)!;
  const fullName = key ? key.slice(key.indexOf("/") + 1) : "none";
  const name = key ? fullName.split("/").at(-1)!.slice(0, 80) : "Work without a repository";
  const others = await w.tx
    .select({ key: project.key, stopped: project.stopped })
    .from(project)
    .where(eq(project.organizationId, w.organizationId));
  const url = !repo ? nowhere(hub) : /^https?:/.test(repo.url) ? repo.url : `https://${key}`;
  const { repository, ...rest } = projectInput.parse({
    name,
    key: freeKey(name, new Set(others.map((o) => o.key))),
    visibility: "private",
    repository: {
      connectionId: key && names(link, key) ? await hostFor(w, { url }) : null,
      fullName,
      cloneUrl: url,
      defaultBranch: repo?.baseBranch ?? "main",
    },
  });
  const [row] = await w.tx
    .insert(project)
    .values({
      id: newId("prj"),
      organizationId: w.organizationId,
      ...rest,
      connectionId: repository.connectionId,
      repository: repository.fullName,
      cloneUrl: repository.cloneUrl,
      defaultBranch: repository.defaultBranch,
      lictoryConnectionId: link.id,
      // The emergency stop holds for what comes after it too.
      ...(others.some((o) => o.stopped) && { stopped: true, pausedAt: new Date() }),
    })
    .returning();
  if (link.connectedBy)
    await w.tx.execute(sql`insert into ${projectMember} (project_id, user_id, role)
      select ${row!.id}, m.user_id, 'maintainer' from member m
      where m.organization_id = ${w.organizationId} and m.user_id = ${link.connectedBy} and m.role in ('owner', 'admin')`);
  await w.audit(
    by,
    "project.create",
    { kind: "project", id: row!.id, name },
    { repository: fullName },
  );
  await w.notify("project", row!.id, row!.id);
  await w.notify("settings", link.id);
  return row!;
}

const inUse = (w: Write, where?: SQL) =>
  w.tx
    .select()
    .from(project)
    .where(and(eq(project.organizationId, w.organizationId), where));
const keyOf = (p: ProjectRow) => address(p.cloneUrl)?.toLowerCase() ?? "";

/** A repository named in the list has its project at once, so its environment is ready before the first session. */
export async function makeListed(hub: Hub, w: Write, link: Of, by: Actor, linked: Linked[] = []) {
  const there = new Set(
    (await inUse(w)).filter((p) => p.lictoryConnectionId === link.id || !p.archivedAt).map(keyOf),
  );
  for (const key of link.repositories) {
    if (key.endsWith("/*") || there.has(key)) continue;
    const known = linked.find((l) => address(l.url)?.toLowerCase() === key);
    await makeProject(hub, w, link, known ?? { url: `https://${key}`, baseBranch: null }, by);
  }
}

/** The projects of what the list no longer lets in are Shift's own again, as soon as nothing works there. */
export async function letGo(hub: Hub, w: Write, link: Of, by: Actor) {
  for (const p of await inUse(w, eq(project.lictoryConnectionId, link.id))) {
    if (p.cloneUrl === nowhere(hub) || allows(link, keyOf(p))) continue;
    const [freed] = await w.tx
      .update(project)
      .set({ lictoryConnectionId: null })
      .where(
        and(
          own(project, w.organizationId, p.id),
          sql`not exists (select 1 from ${job} where ${job.organizationId} = ${w.organizationId}
            and ${job.projectId} = ${p.id} and ${inArray(job.state, [...jobMachine.steps.cancel.from])})`,
        ),
      )
      .returning({ id: project.id });
    if (!freed) continue;
    await w.audit(by, "lictory.unmap", { kind: "project", id: p.id }, { connectionId: link.id });
    await w.notify("project", p.id, p.id);
    await w.notify("settings", link.id);
  }
}
