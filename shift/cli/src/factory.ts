import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { profileInput } from "@lictory/shift-contracts/profiles";
import { projectInput, scheduleInput } from "@lictory/shift-contracts/projects";
import {
  projectEnvironment,
  projectSecretName,
  secretScopes,
} from "@lictory/shift-contracts/environment";
import { triggerInput, fieldProblem } from "@lictory/shift-contracts/automation";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { plain } from "./print.ts";
import { type Client, read, UserError } from "./session.ts";

const schedule = scheduleInput.omit({ projectId: true });
const secret = z.strictObject({ name: projectSecretName, scope: z.enum(secretScopes) });
const spec = z.strictObject({
  agents: z.array(profileInput.strict()).default([]),
  projects: z
    .array(
      projectInput
        .extend({
          environment: projectEnvironment.strict().optional(),
          secrets: z.array(secret).default([]),
          schedules: z.array(schedule.strict()).default([]),
          triggers: z.array(triggerInput.strict()).default([]),
        })
        .strict(),
    )
    .default([]),
});
function unique(names: string[]) {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new UserError(`Duplicate entry ${name}. Use distinct names.`);
    seen.add(name);
  }
}
export async function factory(
  { api, url }: Client,
  command: "export" | "apply" | "plan",
  file: string,
  json = false,
) {
  const projects = (await read(api.projects.$get({ query: {} }))).projects.filter(
    (p) => p.managedBy === "shift",
  );
  const agents = (await read(api.profiles.$get({ query: {} }))).profiles.filter((p) => !p.owner);
  const schedules = (await read(api.schedules.$get({ query: {} }))).schedules;
  const current = await Promise.all(
    projects.map(async (p) => {
      const param = { id: p.id };
      const { secrets, ...environment } = await read(
        api.projects[":id"].environment.$get({ param }),
      );
      const { triggers } = await read(api.projects[":id"].triggers.$get({ param }));
      return {
        ...projectInput.parse(p),
        environment,
        secrets: secrets.map(({ name, scope }) => ({ name, scope })),
        schedules: schedules.filter((s) => s.projectId === p.id).map((s) => schedule.parse(s)),
        triggers: triggers.map((r) => triggerInput.parse(r)),
      };
    }),
  );
  if (command === "export") {
    const data = { agents: agents.map((a) => profileInput.parse(a)), projects: current };
    console.log(json ? JSON.stringify(data) : stringify(data, { lineWidth: 0 }).trimEnd());
    return;
  }
  const source = parse(readFileSync(file, "utf8"), { maxAliasCount: 0, prettyErrors: false });
  const result = spec.safeParse(source);
  if (!result.success) throw new UserError(z.prettifyError(result.error), 64);
  const desired = result.data;
  const problem = fieldProblem(source, desired);
  if (problem) throw new UserError(problem, 64);
  unique(desired.agents.map((a) => a.name));
  unique(desired.projects.map((p) => p.key));
  const changes: { item: string; before: unknown; after: unknown }[] = [];
  const apply = command === "apply";
  function changed(item: string, before: unknown, after: unknown) {
    if (isDeepStrictEqual(before, after)) return false;
    changes.push({ item, before, after });
    if (!json) console.log(plain((before ? "Update " : "Create ") + item));
    return apply;
  }
  const ids = new Map(agents.map((a) => [a.name, a.id]));
  for (const a of desired.agents) if (!ids.has(a.name)) ids.set(a.name, a.name);
  const resolve = (name: string) => ids.get(name) ?? name;
  for (const agent of desired.agents) {
    const old = agents.find((a) => a.name === agent.name);
    const data = { ...agent, helpers: agent.helpers.map(resolve) };
    if (changed("agent " + agent.name, old && profileInput.parse(old), data)) {
      const saved = old
        ? await read(api.profiles[":id"].$put({ param: { id: old.id }, json: data }))
        : await read(api.profiles.$post({ json: data }));
      ids.set(agent.name, saved.id);
    }
  }
  for (const p of desired.projects) {
    const old = current.find((q) => q.key === p.key);
    unique(p.triggers.map((t) => t.name));
    unique(p.schedules.map((s) => s.title));
    unique(p.secrets.map((s) => s.name));
    if (old) unique(old.schedules.map((s) => s.title));
    const data = projectInput.parse(p);
    if (data.defaultProfileId) data.defaultProfileId = resolve(data.defaultProfileId);
    if (data.policy.reviewProfileId)
      data.policy.reviewProfileId = resolve(data.policy.reviewProfileId);
    const labels = data.policy.intake.agents;
    if (labels) for (const [label, name] of Object.entries(labels)) labels[label] = resolve(name);
    let id = projects.find((q) => q.key === p.key)?.id;
    if (changed(p.key, old && projectInput.parse(old), data)) {
      const saved = id
        ? await read(api.projects[":id"].$put({ param: { id }, json: data }))
        : await read(api.projects.$post({ json: data }));
      id = saved.id;
    }
    const param = { id: id! };
    const project = api.projects[":id"];
    for (const s of p.secrets) {
      const before = old?.secrets.find((q) => q.name === s.name);
      const env = "SHIFT_SECRET_" + s.name;
      if (changed(p.key + " secret " + env, before, s)) {
        const value = before ? undefined : process.env[env];
        if (!value && !before) throw new UserError("Set " + env + " and apply again.");
        await read(
          project.secrets[":name"].$put({
            param: { ...param, name: s.name },
            json: { scope: s.scope, ...(value && { value }) },
          }),
        );
      }
    }
    if (p.environment && changed(p.key + " environment", old?.environment, p.environment))
      await read(project.environment.$put({ param, json: p.environment }));
    for (const s of p.schedules) {
      const existing = schedules.find((q) => q.projectId === id && q.title === s.title);
      const next = { ...s, profileId: s.profileId ? resolve(s.profileId) : null };
      if (changed(p.key + " schedule " + s.title, existing && schedule.parse(existing), next)) {
        const body = { ...next, projectId: param.id };
        if (existing)
          await read(api.schedules[":id"].$put({ param: { id: existing.id }, json: body }));
        else await read(api.schedules.$post({ json: body }));
      }
    }
    for (const t of p.triggers) {
      const before = old?.triggers.find((q) => q.name === t.name);
      const next = { ...t, profileId: resolve(t.profileId) };
      if (changed(p.key + " trigger " + t.name, before, next)) {
        if (!t.secretEnv.startsWith("SHIFT_TRIGGER_"))
          throw new UserError("Use a SHIFT_TRIGGER_ variable for the trigger secret.");
        const value = before?.secretEnv === t.secretEnv ? undefined : process.env[t.secretEnv];
        if (!value && before?.secretEnv !== t.secretEnv)
          throw new UserError("Set " + t.secretEnv + " and apply again.");
        const saved = await read(
          project.triggers.$put({ param, json: { ...next, ...(value && { secret: value }) } }),
        );
        if (!json) console.log(url + saved.address);
      }
    }
  }
  if (json) console.log(JSON.stringify({ changes }));
  else if (!changes.length) console.log("Up to date.");
  else if (!apply) console.log(plain(stringify(changes, { lineWidth: 0 })));
}
