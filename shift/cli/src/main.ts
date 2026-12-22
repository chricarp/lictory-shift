#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import type { JobDetail, LiveEvent } from "@lictory/shift-contracts/api";
import { requestedAction } from "@lictory/shift-contracts/requests";
import { eventText, jobRow, plain, table } from "./print.ts";
import { connect, forget, read, save, UserError, type Client } from "./session.ts";

const help = `Lictory Shift

  login <url>                     Sign in with a personal token
  logout
  start <title> [task]            Start a job. The task can come from standard input
      -p, --project <key>  --profile <name>  --base <branch>
      --priority <urgent|normal|low>  --interactive  --watch
      --once <key>                Starts one job however often it runs
  jobs                            -p, --project <key>  --all  --mine  --search <text>
  show <job>
  watch <job>                     Follow until it ends. Exit code 0 completed, 1 failed, 2 canceled
  say <job> <message>             Steer a running job, or send a finished one back
  answer <job> <yes|no|text>      Answer what the job asks
  cancel | hold | resume | retry | interrupt | finish <job>
  projects
  fleet

  --json prints what the server answered. In CI set SHIFT_URL and SHIFT_TOKEN.`;

const options = {
  project: { type: "string", short: "p" },
  profile: { type: "string" },
  base: { type: "string" },
  priority: { type: "string", default: "normal" },
  interactive: { type: "boolean" },
  watch: { type: "boolean", short: "w" },
  once: { type: "string" },
  all: { type: "boolean" },
  mine: { type: "boolean" },
  search: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const satisfies ParseArgsConfig["options"];

function parse() {
  try {
    return parseArgs({ options, allowPositionals: true });
  } catch (error) {
    throw new UserError((error as Error).message, 64);
  }
}

async function main(): Promise<number> {
  const { values: flags, positionals } = parse();
  const [command, ...args] = positionals;
  if (!command || flags.help) {
    console.log(help);
    return command || flags.help ? 0 : 64;
  }
  const need = (value: string | undefined, what: string) => {
    if (!value) throw new UserError(`Say which ${what}: lictory-shift ${command} <${what}>`, 64);
    return value;
  };
  const show = (body: unknown, text: string) =>
    console.log(flags.json ? JSON.stringify(body, null, 2) : text);

  if (command === "login") {
    const url = new URL(need(args[0], "url")).origin;
    const token = await secret(`Token from ${url}/settings/tokens: `);
    await read(connect({ url, token }).api.projects.$get({ query: {} }));
    console.log(`Signed in. Saved to ${save({ url, token })}.`);
    return 0;
  }
  if (command === "logout") {
    forget();
    return 0;
  }

  const client = connect();
  const { api } = client;
  const projects = async () => (await read(api.projects.$get({ query: {} }))).projects;
  const projectId = async (key: string) => {
    const found = (await projects()).find((p) => p.key === key.toUpperCase() || p.id === key);
    if (!found) throw new UserError(`There is no project ${key}. See: lictory-shift projects`);
    return found.id;
  };
  /** A job by its name (PAY-12) or id. */
  const findJob = async (name: string | undefined): Promise<JobDetail> => {
    const wanted = need(name, "job");
    if (!/^[a-z][a-z0-9]{1,9}-\d+$/i.test(wanted))
      return read(api.jobs[":id"].$get({ param: { id: wanted } }));
    const { jobs } = await read(api.jobs.$get({ query: { search: wanted, limit: "100" } }));
    const found = jobs.find((j) => j.name === wanted.toUpperCase());
    if (!found) throw new UserError(`There is no job ${wanted}, or you cannot see it.`);
    return read(api.jobs[":id"].$get({ param: { id: found.id } }));
  };

  switch (command) {
    case "projects": {
      const list = await projects();
      show(
        list,
        table([
          ["KEY", "NAME", "REPOSITORY"],
          ...list.map((p) => [p.key, p.name, p.repository.fullName]),
        ]),
      );
      return 0;
    }
    case "fleet": {
      const fleet = await read(api.fleet.$get());
      const rows = fleet.nodes.map((n) => [
        n.name,
        n.online ? n.state : "offline",
        `${n.running}/${n.machine.slots}`,
        n.machine.harnesses.map((h) => h.id).join(" "),
      ]);
      show(fleet, table([["NODE", "STATE", "JOBS", "AGENTS"], ...rows]));
      return 0;
    }
    case "jobs": {
      const states = flags.all ? {} : { states: "queued,held,assigned,running,waiting" };
      const found = await read(
        api.jobs.$get({
          query: {
            ...states,
            ...(flags.project && { projectId: await projectId(flags.project) }),
            ...(flags.mine && { mine: "true" }),
            ...(flags.search && { search: flags.search }),
          },
        }),
      );
      show(
        found,
        found.jobs.length
          ? table([["JOB", "STATE", "PR", "TITLE", ""], ...found.jobs.map(jobRow)])
          : "Nothing is running.",
      );
      return 0;
    }
    case "start": {
      const title = need(args[0], "title");
      const task =
        args[1] ?? (process.stdin.isTTY ? title : readFileSync(0, "utf8").trim() || title);
      const key = flags.project ?? process.env.SHIFT_PROJECT;
      const list = await projects();
      const target = key ? await projectId(key) : list.length === 1 ? list[0]!.id : null;
      if (!target) throw new UserError("Say which project: --project <key>", 64);
      const job = await read(
        api.jobs.$post(
          {
            json: {
              projectId: target,
              title,
              task,
              baseBranch: flags.base ?? null,
              interactive: flags.interactive ?? false,
              priority: flags.priority as "normal",
              profileId: flags.profile ? await profileId(client, flags.profile) : null,
            },
          },
          flags.once
            ? { headers: { ...client.headers, "idempotency-key": flags.once } }
            : undefined,
        ),
      );
      show(job, `${job.name}  ${client.url}/jobs/${job.id}`);
      return flags.watch ? watch(client, job) : 0;
    }
    case "show": {
      const job = await findJob(args[0]);
      const change = job.change.url
        ? `\n${job.change.url} (${job.change.state}, checks ${job.change.checks})`
        : "";
      const blockers = job.change.blockers.map((b) => `\n  ${b}`).join("");
      show(
        job,
        plain(
          `${job.name}  ${job.title}\n${job.state}${job.reason ? `: ${job.reason}` : ""}${change}${blockers}${job.error ? `\n\n${job.error}` : ""}${job.summary ? `\n\n${job.summary}` : ""}`,
        ),
      );
      return 0;
    }
    case "watch":
      return watch(client, await findJob(args[0]));
    case "say": {
      const job = await findJob(args[0]);
      const text = need(args.slice(1).join(" "), "message");
      const to = job.steps.includes("followUp")
        ? api.jobs[":id"]["follow-ups"]
        : api.jobs[":id"].messages;
      await read(to.$post({ param: { id: job.id }, json: { text } }));
      return 0;
    }
    case "answer": {
      const job = await findJob(args[0]);
      const { requests } = await read(
        api.requests.$get({ query: { jobId: job.id, open: "true" } }),
      );
      const request = requests[0];
      if (!request) throw new UserError(`${job.name} asks nothing.`);
      const text = args.slice(1).join(" ");
      if (!text) {
        const parts = [request.title, request.detail, requestedAction(request.action)];
        console.log(
          plain(
            [
              ...parts.filter((part, i) => part && parts.indexOf(part) === i),
              ...request.options.map((o) => `  ${o.label}`),
            ].join("\n"),
          ),
        );
        return 0;
      }
      if (request.kind === "permission" && !/^(yes|no)$/i.test(text))
        throw new UserError("Answer yes or no.", 64);
      const option = request.options.find(
        (o) => o.label.toLowerCase() === text.toLowerCase() || o.id === text,
      );
      const decision =
        request.kind === "question" ? "answer" : text.toLowerCase() === "yes" ? "approve" : "deny";
      await read(
        api.requests[":id"].answer.$post({
          param: { id: request.id },
          json: {
            decision,
            optionId: option?.id ?? null,
            text: request.kind === "question" && !option ? text : null,
          },
        }),
      );
      return 0;
    }
    case "cancel":
    case "hold":
    case "resume":
    case "retry":
    case "interrupt":
    case "finish": {
      const job = await findJob(args[0]);
      await read(api.jobs[":id"].steps.$post({ param: { id: job.id }, json: { step: command } }));
      return 0;
    }
    default:
      throw new UserError(`There is no command ${command}. See: lictory-shift --help`, 64);
  }
}

async function profileId(client: Client, name: string): Promise<string> {
  const response = await fetch(`${client.url}/api/v1/profiles`, { headers: client.headers });
  const { profiles } = await read<{ profiles: { id: string; name: string }[] }>(
    Promise.resolve(response),
  );
  const found = profiles.find((p) => p.name.toLowerCase() === name.toLowerCase() || p.id === name);
  if (!found) throw new UserError(`There is no profile ${name}.`);
  return found.id;
}

/** Reads a secret without showing it. Piped input works too. */
async function secret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return readFileSync(0, "utf8").trim();
  process.stdout.write(prompt);
  const lines = createInterface({ input: process.stdin, output: undefined, terminal: true });
  const value = await lines.question("");
  lines.close();
  process.stdout.write("\n");
  return value.trim();
}

const exits: Record<string, number> = { completed: 0, failed: 1, canceled: 2 };
/** Prints the log until the job ends. Notices say when to look; the log itself is read by sequence, so a lost connection loses nothing. */
async function watch({ api, url, headers }: Client, from: JobDetail): Promise<number> {
  const param = { id: from.id };
  let after = 0;
  let wake = () => {};
  const stop = new AbortController();
  const listen = (async () => {
    while (!stop.signal.aborted) {
      const response = await fetch(`${url}/api/v1/live?log=${encodeURIComponent(from.id)}`, {
        headers,
        signal: stop.signal,
      });
      let rest = "";
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        const parts = (rest + chunk).split("\n\n");
        rest = parts.pop()!;
        for (const part of parts) {
          const data = part.match(/^data: (.+)$/m)?.[1];
          if (!part.includes("event: change") || !data) continue;
          const batch = JSON.parse(data) as LiveEvent | LiveEvent[];
          if ((Array.isArray(batch) ? batch : [batch]).some((e) => e.id === from.id)) wake();
        }
      }
    }
  })().catch(() => {});
  try {
    for (;;) {
      // Listening starts before the look, and a poll covers a stream that is down.
      const woken = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        wake = () => (clearTimeout(timer), resolve());
      });
      const job = await read(api.jobs[":id"].$get({ param }));
      for (;;) {
        const { events } = await read(
          api.jobs[":id"].events.$get({ param, query: { after: String(after), limit: "500" } }),
        );
        for (const event of events) {
          const text = eventText(event);
          if (text !== null) console.log(text);
          after = event.seq;
        }
        if (events.length < 500) break;
      }
      const exit = exits[job.state];
      if (exit !== undefined) {
        if (job.error) console.error(plain(job.error));
        return exit;
      }
      await woken;
    }
  } finally {
    stop.abort();
    await listen;
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  if (!(error instanceof UserError)) throw error;
  console.error(plain(error.message));
  process.exitCode = error.exitCode;
}
