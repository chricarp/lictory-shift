#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { agentStep } from "@lictory/shift-contracts/agent-versions";
import { codingTool } from "@lictory/shift-contracts/profiles";
import type { UsageGroup } from "@lictory/shift-contracts/usage";
import { jobRow, plain, table } from "./print.ts";
import { connect, forget, read, save, UserError } from "./session.ts";
import { local, matches, remote } from "./git.ts";
import { question, timeout, watch } from "./watch.ts";

const help = `Lictory Shift
  login <hub> | logout
  projects | agents | machines [drain|resume <id>]
  machines agents                 Versions of the coding agents
  machines update|back|automatic|off <agent> | fix <agent> <version> | check
  start [title] <task|->          Use - to read stdin (50,000 characters)
      -p, --project <key>  --agent <name>  --base <branch>
      --pull <number>             Repair that pull request on its branch. Title and task optional
      --interactive  --watch
      --once <key>                Replay safely, even after failure. Use retry to run again
  jobs [--all] [--search text]    Lists accept --mine -p KEY --limit N --cursor ID
  attention | report --since <date>
  usage [--since <date>]          --by project, agent, person, model or day. Tokens need usage:read
  show | diff | checkout <job>
  handoff <job> [message]         Push local commits and continue the job
  watch <job>                     --until ready  --timeout seconds  --exit-on-request
  say <job> <message> [--once key]
  answer <job> [request-id yes|no|text]
  cancel | hold | resume | retry | interrupt | finish | publish <job>
  --json                          Watch prints JSON lines and ends with the job

Exit 0 success, 1 failed, 2 canceled, 3 needs answer, 4 timeout, 5 unreachable,
6 refused, 64 usage. In CI set SHIFT_URL and SHIFT_TOKEN.`;
const usageGroups: readonly UsageGroup[] = ["project", "agent", "person", "model", "day"];
const str = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const options = {
  project: { ...str, short: "p" },
  agent: str,
  base: str,
  pull: str,
  interactive: flag,
  watch: { ...flag, short: "w" },
  once: str,
  all: flag,
  mine: flag,
  search: str,
  json: flag,
  timeout: str,
  until: str,
  "exit-on-request": flag,
  limit: str,
  cursor: str,
  since: str,
  by: str,
  help: { ...flag, short: "h" },
  version: flag,
} as const;

async function task(input: string) {
  if (input !== "-") return input;
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) {
    text += part;
    if (text.length > 50000)
      throw new UserError("Tasks accept up to 50,000 characters. Send a shorter excerpt.", 64);
  }
  if (!text.trim() || text.includes("\0"))
    throw new UserError("Send nonempty text without NUL characters.", 64);
  return text;
}

async function login(raw: string) {
  const parsed = URL.parse(raw.includes("://") ? raw : "https://" + raw);
  if (
    !parsed ||
    parsed.username ||
    parsed.password ||
    !(
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
    )
  )
    throw new UserError("Use the HTTPS address of your hub.", 64);
  const url = parsed.origin;
  const token = "shift_" + randomBytes(32).toString("base64url");
  const code = createHash("sha256").update(token).digest("hex");
  console.error(`Open ${url}/cli/login and enter this code:\n${code}`);
  for (let i = 0; i < 100; i++) {
    const res = await fetch(url + "/api/v1/projects", {
      headers: { authorization: "Bearer " + token },
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    }).catch(() => {
      throw new UserError("Cannot reach the hub. Check its address and try again.", 5);
    });
    await res.body?.cancel();
    if (res.ok) return save({ url, token });
    if (res.status !== 401)
      throw new UserError(`The hub answered ${res.status}. Check the address and try again.`);
    await delay(3000);
  }
  throw new UserError("Login timed out. Run login again.", 4);
}
async function main() {
  const {
    values: f,
    positionals: [cmd, ...args],
  } = parseArgs({ options, allowPositionals: true });
  const need = (v: string | undefined, name: string) => {
    if (!v) throw new UserError(`Supply ${name}. See lictory-shift --help.`, 64);
    return v;
  };
  const show = (body: unknown, text: string) =>
    console.log(f.json ? JSON.stringify(body) : plain(text));
  if (f.version && !cmd) {
    const version = createHash("sha256")
      .update(readFileSync(process.argv[1]!))
      .digest("hex")
      .slice(0, 12);
    show({ version }, "lictory-shift " + version);
    return 0;
  }
  if (!cmd || f.help) {
    console.log(help);
    return f.help ? 0 : 64;
  }
  const list = ["mine", "project", "limit", "cursor"];
  const watching = ["timeout", "exit-on-request"];
  const flags: Record<string, string[]> = {
    agents: ["project"],
    jobs: [...list, "all", "search"],
    attention: list,
    report: [...list, "since"],
    usage: ["mine", "project", "since", "by"],
    start: [
      "project",
      "agent",
      "base",
      "pull",
      "interactive",
      "watch",
      "once",
      ...(f.watch ? watching : []),
    ],
    watch: [...watching, "until"],
    say: ["once"],
    handoff: ["once"],
  };
  for (const key of Object.keys(f))
    if (key !== "json" && !flags[cmd]?.includes(key))
      throw new UserError(
        `--${key} does not apply to ${cmd}.${cmd === "start" && watching.includes(key) ? " Add --watch." : ""}`,
        64,
      );
  if (cmd === "login") {
    const file = await login(need(args[0], "hub URL"));
    show({ file }, "Signed in. Saved to " + file);
    return 0;
  }
  if (cmd === "logout") {
    forget();
    show({ ok: true }, "Signed out.");
    return 0;
  }
  if (f.until !== undefined && f.until !== "ready") throw new UserError("Use --until ready.", 64);
  timeout(f);
  const client = connect(),
    { api } = client;
  const projects = async () => (await read(api.projects.$get({ query: {} }))).projects;
  const project = async (key = f.project ?? process.env.SHIFT_PROJECT) => {
    const list = await projects();
    const origin = remote();
    const choices = key
      ? list.filter((p) => p.key === key.toUpperCase() || p.id === key)
      : origin
        ? list.filter((p) => matches(p.repository.cloneUrl, origin))
        : list;
    if (choices.length !== 1)
      throw new UserError("Choose a project with --project KEY. See lictory-shift projects.", 64);
    return choices[0]!;
  };
  const agents = async (projectId: string) =>
    (await read(api.agents.$get({ query: { projectId } }))).agents;
  const find = () => read(api.jobs[":id"].$get({ param: { id: need(args[0], "job") } }));
  const once =
    f.once === undefined
      ? undefined
      : { headers: { ...client.headers, "idempotency-key": need(f.once, "key") } };
  const filters = async () => ({
    ...(f.project && { projectId: (await project()).id }),
    ...(f.mine && { mine: "true" }),
  });
  const more = (next: string | null) => {
    if (next && !f.json) console.error("More results. Continue with --cursor " + next);
  };
  const cost = (n: number | null) => (n === null ? "unpriced" : "$" + (n / 1e6).toFixed(4));
  switch (cmd) {
    case "projects": {
      const list = await projects();
      show(
        list,
        table([
          ["KEY", "NAME", "REPOSITORY"],
          ...list.map((p) => [p.key, p.name, p.repository.fullName]),
        ]),
      );
      break;
    }
    case "agents": {
      const list = await agents((await project()).id);
      show(
        list,
        table([
          ["AGENT", "MODEL", "AVAILABILITY"],
          ...list.map((p) => [
            p.name,
            p.model ?? p.codingTool,
            p.problem ?? p.wait?.text ?? "ready",
          ]),
        ]),
      );
      break;
    }
    case "machines": {
      const [step, id, version] = args;
      if (step === "agents" || step === "check") {
        if (args.length > 1) throw new UserError(`Use machines ${step}.`, 64);
        if (step === "check") await read(api.machines.agents.check.$post());
        const { agents, machines } = await read(api.machines.$get());
        show(
          { agents, machines: machines.map(({ id, name, agents }) => ({ id, name, agents })) },
          table([
            ["AGENT", "MODE", "VERSION", "NEWEST", "MACHINES", "PROBLEM"],
            ...agents.map((a) => {
              const its = machines.flatMap((m) => m.agents.filter((x) => x.id === a.id));
              const failed = a.stopped && `${a.stopped.version} failed on ${a.stopped.machine}`;
              return [
                a.id,
                a.mode,
                a.version ?? "-",
                a.newest ?? "-",
                `${its.filter((x) => x.version && x.version === a.version).length}/${its.length}`,
                failed ?? a.problem ?? "",
              ];
            }),
          ]),
        );
        break;
      }
      const known = agentStep.safeParse({ step, version });
      if (known.success) {
        const tool = codingTool.safeParse(id);
        if (!tool.success || args.length !== (step === "fix" ? 3 : 2))
          throw new UserError(`Name one agent: ${codingTool.options.join(", ")}.`, 64);
        show(
          await read(
            api.machines.agents[":tool"].$post({ param: { tool: tool.data }, json: known.data }),
          ),
          tool.data,
        );
        break;
      }
      if (args.length) {
        if (args.length !== 2 || !id || (step !== "drain" && step !== "resume"))
          throw new UserError(
            step === "fix"
              ? "Use machines fix <agent> <version>, with a version such as 1.2.3."
              : "Use machines drain <id>, or see machines in --help.",
            64,
          );
        show(await read(api.machines[":id"].steps.$post({ param: { id }, json: { step } })), id);
        break;
      }
      const fleet = await read(api.machines.$get());
      show(
        fleet,
        table([
          ["ID", "MACHINE", "STATE", "JOBS", "CODING TOOLS"],
          ...fleet.machines.map((n) => [
            n.id,
            n.name,
            n.online ? n.state : "offline",
            n.running + "/" + n.machine.slots,
            n.machine.codingTools.map((h) => `${h.id} ${h.version}`).join(", "),
          ]),
        ]),
      );
      break;
    }
    case "report": {
      const from = new Date(need(f.since, "--since date"));
      if (!Number.isFinite(+from)) throw new UserError("Use an ISO date for --since.", 64);
      const query = { ...(await filters()), since: from.toISOString() };
      const [totals, page] = await Promise.all([
        read(api.summary.$get({ query })),
        read(
          api.jobs.$get({
            query: {
              ...query,
              ...(f.limit && { limit: f.limit }),
              ...(f.cursor && { before: f.cursor }),
            },
          }),
        ),
      ]);
      const r = { ...totals, ...page };
      show(
        r,
        `Since ${r.since}  ${r.finished} finished  ${r.merged} merged  ${r.waiting} waiting  ${Object.values(r.failed).reduce((a, b) => a + b, 0)} failed  ${cost(r.costMicroUsd)}  ${r.unpriced} unpriced`,
      );
      if (!f.json && r.jobs.length)
        console.log(table([["JOB", "STATE", "CHANGE", "TITLE", ""], ...r.jobs.map(jobRow)]));
      more(r.next);
      break;
    }
    case "usage": {
      const group = usageGroups.find((g) => g === (f.by ?? "project"));
      if (!group) throw new UserError(`Use --by ${usageGroups.join(", ")}.`, 64);
      const r = await read(
        api.usage.$get({
          query: { ...(await filters()), group, ...(f.since && { from: f.since }) },
        }),
      );
      const row = (name: string, u: (typeof r)["total"]) => [
        name,
        cost(u.costMicroUsd),
        String(u.inputTokens + u.outputTokens),
        String(u.calls),
      ];
      show(
        r,
        table([
          [group.toUpperCase(), "COST", "TOKENS", "CALLS"],
          ...r.groups.map((g) => row(g.label ?? g.key ?? "-", g)),
          row(`${r.from} to ${r.to}`, r.total),
        ]),
      );
      break;
    }
    case "attention": {
      const r = await read(
        api.attention.$get({
          query: {
            ...(await filters()),
            ...(f.limit && { limit: f.limit }),
            ...(f.cursor && { cursor: f.cursor }),
          },
        }),
      );
      show(
        r,
        table([
          ["JOB", "ACTION", "REASON"],
          ...r.items.map((i) => [
            i.job.name,
            i.action,
            i.request ? question(i.request) : (i.reason ?? i.job.title),
          ]),
        ]),
      );
      more(r.next);
      break;
    }
    case "jobs": {
      const r = await read(
        api.jobs.$get({
          query: {
            ...(await filters()),
            ...(!f.all && !f.search && { states: "queued,held,assigned,running,waiting,failed" }),
            ...(f.limit && { limit: f.limit }),
            ...(f.cursor && { before: f.cursor }),
            ...(f.search && { search: f.search }),
          },
        }),
      );
      show(
        r,
        r.jobs.length
          ? table([["JOB", "STATE", "PR", "TITLE", ""], ...r.jobs.map(jobRow)])
          : "No matching jobs.",
      );
      more(r.next);
      break;
    }
    case "start": {
      if (args.length > 2) throw new UserError("Quote the task or use - to read stdin.", 64);
      if (f.pull !== undefined && !/^[1-9]\d{0,8}$/.test(f.pull))
        throw new UserError("Give --pull the number of a pull request.", 64);
      const pull = f.pull ? Number(f.pull) : undefined;
      const text = await task(args[1] ?? (pull ? (args[0] ?? "") : need(args[0], "task")));
      const p = await project();
      const agent = f.agent;
      const agentId = agent
        ? need(
            (await agents(p.id)).find(
              (a) => a.id === agent || a.name.toLowerCase() === agent.toLowerCase(),
            )?.id,
            "a listed agent",
          )
        : null;
      const job = await read(
        api.jobs.$post(
          {
            json: {
              projectId: p.id,
              // One text alone is the task. Its change gets a name from the agent.
              ...(args.length > 1 && { title: args[0] }),
              task: text,
              agentId,
              baseBranch: f.base ?? null,
              ...(pull && { pull }),
              interactive: !!f.interactive,
            },
          },
          once,
        ),
      );
      show({ type: "receipt", jobId: job.id, ...job }, `${job.name}  ${client.url}/jobs/${job.id}`);
      if (f.watch) return watch(client, job.id, f);
      break;
    }
    case "show": {
      const job = await find();
      show(
        job,
        [
          job.name + "  " + job.title,
          job.state,
          job.reason,
          job.change.branch,
          job.change.url,
          cost(job.usage.costMicroUsd),
          ...job.change.blockers,
          job.error,
          job.summary,
        ]
          .filter(Boolean)
          .join("\n"),
      );
      break;
    }
    case "diff": {
      const diff = await read(api.jobs[":id"].diff.$get({ param: { id: (await find()).id } }));
      show(
        diff,
        [
          ...diff.files.map((file) => file.patch ?? file.path + " (patch unavailable)"),
          diff.truncated ? "Incomplete diff. Download the patch or check out the branch." : "",
        ].join("\n"),
      );
      break;
    }
    case "watch":
      return watch(client, need(args[0], "job"), f);
    case "checkout":
    case "handoff":
    case "say": {
      const job = await find();
      const param = { id: job.id };
      let text = args.slice(1).join(" ");
      if (cmd !== "say") {
        const value = local(
          job,
          (await project(job.projectId)).repository.cloneUrl,
          cmd === "handoff",
        );
        if (cmd === "checkout") {
          show({ branch: value }, value);
          break;
        }
        text = "Continue from my commits through " + value + ". " + text;
        try {
          await read(api.jobs[":id"].messages.$post({ param, json: { text } }, once));
        } catch (error) {
          throw new UserError(
            `Pushed ${value}. Could not confirm continuation. Check ${job.name} before retrying. ${(error as Error).message}`,
          );
        }
      } else {
        const to = api.jobs[":id"].messages;
        const sent = await read(to.$post({ param, json: { text: need(text, "message") } }, once));
        if (sent.waitsForAnswer) {
          show(
            { ok: true, id: job.id, waitsForAnswer: true },
            `${job.name} reads this after an answer: lictory-shift answer ${job.name}`,
          );
          break;
        }
      }
      show({ ok: true, id: job.id }, job.name);
      break;
    }
    case "answer": {
      const job = await find();
      const { requests } = await read(
        api.requests.$get({ query: { jobId: job.id, open: "true" } }),
      );
      if (args.length === 1) {
        show(requests, requests.map(question).join("\n") || "No open requests.");
        break;
      }
      const text = need(args.slice(2).join(" "), "request ID and answer");
      const r = requests.find((q) => q.id === args[1]);
      if (!r)
        throw new UserError("That request is no longer open. Run answer with only the job name.");
      if (r.kind === "permission" && !/^(yes|no)$/i.test(text))
        throw new UserError("Answer yes or no.", 64);
      const named = (given: string) =>
        r.options.find((o) => o.label.toLowerCase() === given.toLowerCase() || o.id === given);
      const option = named(text);
      // Several are given with commas, as long as each is one of them.
      const several = r.multiple ? text.split(",").map((part) => named(part.trim())) : [];
      const chosen = option
        ? [option]
        : several.includes(undefined)
          ? []
          : several.flatMap((o) => o ?? []);
      const decision =
        r.kind === "question" ? "answer" : text.toLowerCase() === "yes" ? "approve" : "deny";
      show(
        await read(
          api.requests[":id"].answer.$post({
            param: { id: r.id },
            json: {
              decision,
              optionIds: chosen.map((o) => o.id),
              text: r.kind === "question" && !chosen.length ? text : null,
            },
          }),
        ),
        job.name,
      );
      break;
    }
    case "cancel":
    case "hold":
    case "resume":
    case "retry":
    case "interrupt":
    case "finish":
    case "publish": {
      const job = await find();
      show(
        await read(api.jobs[":id"].steps.$post({ param: { id: job.id }, json: { step: cmd } })),
        job.name,
      );
      break;
    }
    default:
      throw new UserError(`Unknown command ${cmd}. See lictory-shift --help.`, 64);
  }
  return 0;
}
try {
  process.exitCode = await main();
} catch (error) {
  const message = plain((error as Error).message);
  console.error(process.argv.includes("--json") ? JSON.stringify({ error: message }) : message);
  process.exitCode = error instanceof UserError ? error.exitCode : 64;
}
