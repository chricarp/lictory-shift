import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  codingTools,
  SIGN_IN_MINUTES,
  signInTerminal,
  type SignInReport,
  type SignInResult,
} from "@lictory/shift-contracts";
import { z } from "zod";
import type { Config } from "./config.ts";
import { Egress } from "./egress.ts";
import { info, reason, secrets, warn } from "./log.ts";
import { logins, place, planOf, quiet, taken, type PlanTool, type Seen } from "./logins.ts";
import { plainEnvironment } from "./environment.ts";
import { killGroup } from "./proc.ts";
import type { AgentId } from "./sandbox/agent-volumes.ts";
import type { Sandbox, SandboxHost } from "./sandbox/sandbox.ts";

// The plans this machine is signed in to. The vendor's own program signs in, here and once for each
// machine, and what it writes stays here: the hub hears only as whom and whether it works.

const HOUR = 3600_000;
const LOOK_EVERY = 6 * HOUR;
const entry = z.object({
  connectionId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  tool: z.enum(["claude", "codex", "copilot"]),
  /** Another for every time somebody signs in. */
  serial: z.string(),
  ended: z.boolean(),
  /** A job may have changed it: the vendor has to say whose it is before anybody uses it again. */
  doubt: z.boolean(),
  /** The vendor's name for the account. Null: not known yet. */
  id: z.string().nullable(),
  account: z.string().nullable(),
  until: z.string().nullable(),
  problem: z.string().nullable(),
  checkedAt: z.string().nullable(),
  /** The attempt that has a copy. */
  lentTo: z.string().nullable(),
  login: z.string(),
});
type Entry = z.infer<typeof entry> & {
  /** One thing at a time. */
  turn: Promise<unknown>;
  returned: PromiseWithResolvers<void> | null;
  lookAfter: number;
  tries: number;
};

/** A job was given a sign-in that is not here any more, or does not work. */
export class SignInGone extends Error {}

/** What a job has of a sign-in until it is over. */
export type Loan = {
  connectionId: string;
  tool: PlanTool;
  login: string;
  tokens: string[];
  /** Keeps what the program renewed meanwhile, so that a crash does not cost it. Returns new tokens. */
  keep(text: string | null): Promise<string[]>;
  /**
   * Whether its vendor ended it, for when a turn failed and nobody said why. Only for a login that no
   * program renews: asking about another would cost the job its copy.
   */
  ended(): Promise<boolean>;
  /** The job is over. `refused`: the vendor did not take it. */
  back(text: string | null, refused: boolean): Promise<void>;
};

export type SignInsInput = {
  dir: string;
  config: Config;
  host: SandboxHost;
  /** The version of a tool that jobs get here. Null: the image's own. */
  agent: (tool: PlanTool) => AgentId | null;
  /** The hub should hear of it now. */
  changed?: () => void;
};

const plain = (text: string, max: number) =>
  // oxlint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);

export class SignIns {
  readonly #in: SignInsInput;
  readonly #entries = new Map<string, Entry>();
  readonly #terminals = new Map<string, AbortController>();
  /** What makes the log forget the tokens it must not print, by their plan. */
  readonly #hidden = new Map<string, (() => void)[]>();
  /** Signed out while a job had a copy. */
  readonly #leaving = new Set<string>();
  readonly #working = new Set<Promise<unknown>>();
  readonly #stop = new AbortController();
  #tending = false;
  constructor(input: SignInsInput) {
    this.#in = input;
  }

  /** `saving`: attempts of a killed run whose work is still to be saved. Their copies come back later. */
  async open(saving: readonly string[]): Promise<void> {
    // A killed node may have left one half written, with a login in it.
    for (const name of await readdir(this.#in.dir).catch((): string[] => []))
      if (!name.endsWith(".json")) await rm(join(this.#in.dir, name), { force: true });
    await this.#read();
    for (const e of this.#entries.values()) {
      if (!e.lentTo || saving.includes(e.lentTo)) continue;
      e.lentTo = null;
      e.returned?.resolve();
      e.doubt = true;
      await this.#save(e);
    }
  }

  get report(): SignInReport[] {
    return [...this.#entries.values()].map((e) => ({
      connectionId: e.connectionId,
      serial: e.serial,
      state: e.ended ? "ended" : e.doubt && !e.lentTo ? "checking" : "signed_in",
      account: e.account,
      until: e.until,
      problem: e.problem,
      checkedAt: e.checkedAt,
    }));
  }

  // ------------------------------------------------------------- the files

  #path(connectionId: string) {
    return join(this.#in.dir, `${connectionId}.json`);
  }
  /** Takes over what the command on this machine wrote, and drops what somebody removed. */
  async #read() {
    const found = new Set<string>();
    let changed = false;
    const gone = (error: NodeJS.ErrnoException) => error.code === "ENOENT";
    // What cannot be read right now is not removed, and no reason to forget anybody.
    const names = await readdir(this.#in.dir).catch((error) => (gone(error) ? [] : null));
    if (!names) return;
    for (const name of names) {
      const id = /^([A-Za-z0-9_-]{1,100})\.json$/.exec(name)?.[1];
      if (!id) continue;
      const text = await readFile(this.#path(id), "utf8").catch((error) => {
        if (!gone(error)) found.add(id);
        return null;
      });
      if (text === null) continue;
      let read;
      try {
        read = entry.parse(JSON.parse(text));
      } catch {
        warn("A sign-in here is damaged. Sign in again.", { plan: id });
        await rm(this.#path(id), { force: true });
        continue;
      }
      found.add(id);
      if (this.#entries.get(id)?.serial === read.serial) continue;
      this.#take(read);
      changed = true;
    }
    for (const id of this.#entries.keys()) if (!found.has(id)) changed = this.#entries.delete(id);
    if (changed) this.#in.changed?.();
  }
  #take(read: z.infer<typeof entry>): Entry {
    const e: Entry = {
      ...read,
      turn: Promise.resolve(),
      returned: read.lentTo ? Promise.withResolvers() : null,
      lookAfter: read.doubt || !read.checkedAt ? 0 : Date.parse(read.checkedAt) + LOOK_EVERY,
      tries: 0,
    };
    this.#entries.set(read.connectionId, e);
    this.#hide(e, e.login);
    return e;
  }
  async #save(e: Entry) {
    const text = JSON.stringify(entry.parse(e));
    const path = this.#path(e.connectionId);
    try {
      await mkdir(this.#in.dir, { recursive: true, mode: 0o700 });
      const file = await open(`${path}.${process.pid}`, "w", 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(`${path}.${process.pid}`, path);
    } catch (error) {
      await rm(`${path}.${process.pid}`, { force: true }).catch(() => {});
      warn("Could not store a sign-in", { plan: e.connectionId, error: reason(error) });
    }
  }
  /** Keeps its tokens out of the log, and returns them. Older ones open nothing any more. */
  #hide({ connectionId, tool }: Entry, login: string): string[] {
    const tokens = logins[tool].tokens(login);
    const hidden = this.#hidden.get(connectionId) ?? [];
    this.#hidden.set(connectionId, hidden);
    hidden.push(secrets.add(...tokens));
    for (const forget of hidden.splice(0, hidden.length - 4)) forget();
    return tokens;
  }
  #current(e: Entry) {
    return this.#entries.get(e.connectionId) === e;
  }
  /** False: somebody signed in again or out meanwhile. */
  async #still(e: Entry) {
    await this.#read();
    return this.#current(e);
  }
  #alone<T>(e: Entry, work: () => Promise<T>): Promise<T> {
    const done = e.turn.then(work);
    e.turn = done.catch(() => {});
    return done;
  }
  /** Ends before the node does. */
  #track<T>(work: Promise<T>): Promise<T> {
    const known = work.catch(() => {}).finally(() => this.#working.delete(known));
    this.#working.add(known);
    return work;
  }

  // ------------------------------------------------------------ the program

  /** A sandbox like a job's, with nothing of any job in it and the vendor in reach. */
  async #within<T>(tool: PlanTool, work: (sandbox: Sandbox) => Promise<T>): Promise<T> {
    const { config, host, agent } = this.#in;
    const { SHIFT_NODE_EGRESS: mode, SHIFT_NODE_EGRESS_ALLOW: allow } = config;
    const egress =
      host.isolation === "process" || mode === "open"
        ? null
        : new Egress(
            {
              mode,
              allow: [...allow, ...planOf(tool).hosts],
              project: null,
              hub: config.SHIFT_URL,
            },
            (name) => info("A sign-in was refused a connection", { host: name }),
          );
    const version = agent(tool);
    const sandbox = await host.open(
      `signin-${randomBytes(6).toString("hex")}`,
      egress,
      null,
      version ? [version] : [],
    );
    try {
      return await work(sandbox);
    } finally {
      egress?.close();
      await sandbox
        .destroy()
        .catch((error) => warn("Could not remove a sandbox", { error: reason(error) }));
    }
  }

  /**
   * Asks the program whether a sign-in works and whose it is, and keeps what it renewed. A job's copy
   * is asked about in a sandbox that never had the job in it.
   */
  async #look(e: Entry, renew: boolean) {
    if (!this.#current(e) || e.ended || e.lentTo || this.#stop.signal.aborted) return;
    const { label } = codingTools[e.tool];
    const seen = await this.#within(e.tool, (sandbox) =>
      logins[e.tool].look(sandbox, e.login, renew),
    ).catch((error): Seen => {
      warn("Could not check a sign-in", { plan: e.connectionId, error: reason(error) });
      return { state: "unknown", login: e.login };
    });
    if (!(await this.#still(e))) return;
    this.#learn(e, seen, `${label} no longer accepts this sign-in.`);
    await this.#save(e);
    this.#in.changed?.();
  }
  #learn(e: Entry, seen: Seen, refused: string) {
    if (seen.state === "ended") return this.#end(e, refused);
    e.login = seen.login;
    this.#hide(e, e.login);
    if (seen.state === "unknown") {
      e.lookAfter = Date.now() + Math.min(HOUR / 2, 60_000 * 2 ** e.tries++);
      // Jobs wait for it, and by now somebody has to know why.
      if (e.doubt && e.tries > 2)
        e.problem = `This machine cannot ask ${codingTools[e.tool].label} whether the sign-in works. Look whether it reaches ${planOf(e.tool).hosts[0]}.`;
      return;
    }
    if (e.id !== null && e.id !== seen.id)
      return this.#end(e, "A job left the sign-in of another account. Shift did not take it.");
    Object.assign(e, {
      id: seen.id,
      account: plain(seen.account, 200),
      until: seen.until,
      problem: null,
      doubt: false,
      checkedAt: new Date().toISOString(),
      lookAfter: Date.now() + LOOK_EVERY,
      tries: 0,
    });
  }
  #end(e: Entry, problem: string) {
    info("A sign-in ended", { plan: e.connectionId, problem });
    Object.assign(e, {
      ended: true,
      doubt: false,
      login: "",
      problem: plain(problem, 300),
      checkedAt: new Date().toISOString(),
    });
  }

  /** With every heartbeat. Looks at one that is due, beside it. */
  async tend(): Promise<void> {
    await this.#read();
    if (this.#tending) return;
    const due = [...this.#entries.values()].find(
      (e) => !e.ended && !e.lentTo && Date.now() >= e.lookAfter,
    );
    if (!due) return;
    this.#tending = true;
    void this.#track(this.#alone(due, () => this.#look(due, true))).finally(
      () => (this.#tending = false),
    );
  }

  // --------------------------------------------------------------- for jobs

  /** One job at a time has it. Another waits here until it is back and looked at. */
  async lend(
    attemptId: string,
    { connectionId, serial }: { connectionId: string; serial: string },
    signal: AbortSignal,
  ): Promise<Loan> {
    const gone = Promise.withResolvers<never>();
    gone.promise.catch(() => {});
    const left = () => gone.reject(signal.reason);
    signal.addEventListener("abort", left, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        const e = this.#entries.get(connectionId);
        if (!e || e.serial !== serial || e.ended)
          throw new SignInGone("This machine is no longer signed in to the plan of this job.");
        if (e.lentTo) {
          await Promise.race([e.returned!.promise, gone.promise]);
          continue;
        }
        const given = await Promise.race([
          this.#alone(e, async () => {
            if (signal.aborted || !(await this.#still(e)) || e.ended || e.lentTo) return false;
            if (e.doubt)
              throw new SignInGone("This machine is checking its sign-in to the plan of this job.");
            e.lentTo = attemptId;
            e.returned = Promise.withResolvers();
            await this.#save(e);
            if (!signal.aborted) return true;
            e.lentTo = null;
            e.returned.resolve();
            await this.#save(e);
            return false;
          }),
          gone.promise,
        ]);
        if (given) return this.#loan(e);
      }
    } finally {
      signal.removeEventListener("abort", left);
    }
  }
  /** What an attempt of a killed run had. */
  lentTo(attemptId: string): Loan[] {
    return [...this.#entries.values()]
      .filter((e) => e.lentTo === attemptId)
      .map((e) => this.#loan(e));
  }
  #loan(e: Entry): Loan {
    const { tool, connectionId, login: given } = e;
    let newest = given;
    const keep = async (text: string | null) => {
      const next = text && logins[tool].renewed(newest, text);
      if (!next) return [];
      newest = next;
      if (await this.#still(e)) {
        e.login = next;
        e.doubt = true;
        await this.#save(e);
      }
      return this.#hide(e, next);
    };
    return {
      connectionId,
      tool,
      login: given,
      tokens: logins[tool].tokens(given),
      keep,
      ended: async () => {
        const { renews, look } = logins[tool];
        if (renews) return false;
        const seen = await this.#within(tool, (sandbox) => look(sandbox, given, false));
        return seen.state === "ended";
      },
      back: async (text, refused) => {
        await keep(text);
        if (!(await this.#still(e))) {
          if (this.#leaving.delete(e.serial)) void this.#track(this.#signOut(tool, newest));
          return;
        }
        e.lentTo = null;
        const changed = e.doubt || text !== given;
        if (refused) this.#end(e, `${codingTools[tool].label} no longer accepts this sign-in.`);
        else e.doubt = changed && logins[tool].renews;
        if (e.doubt) e.lookAfter = 0;
        await this.#save(e);
        // The next job waits for the turn, not only for the copy.
        void this.#track(this.#alone(e, () => this.#look(e, changed)));
        e.returned?.resolve();
        e.returned = null;
        this.#in.changed?.();
      },
    };
  }

  // -------------------------------------------------------------- for people

  /**
   * Runs the vendor's own sign-in with a person at the other end. What it prints and they type goes
   * nowhere else. Afterwards the program itself says whether it worked.
   */
  terminal(
    { connectionId, tool }: { connectionId: string; tool: PlanTool },
    { typed, out }: { typed: Readable; out: Writable },
    left: AbortSignal,
  ): Promise<SignInResult> {
    this.#terminals.get(connectionId)?.abort(new Error("Somebody began again."));
    const mine = new AbortController();
    this.#terminals.set(connectionId, mine);
    const signal = AbortSignal.any([
      left,
      mine.signal,
      this.#stop.signal,
      AbortSignal.timeout(SIGN_IN_MINUTES * 60_000),
    ]);
    const { label } = codingTools[tool];
    const { signIn, look } = logins[tool];
    const work = this.#within(tool, async (sandbox): Promise<SignInResult> => {
      signal.throwIfAborted();
      await place(sandbox, tool, null);
      const code = await converse(sandbox, signIn, { typed, out }, signal);
      // The person may have left something running.
      await sandbox.stop();
      const login = await taken(sandbox, tool);
      if (!login)
        return {
          account: null,
          problem:
            code === 127
              ? `This machine does not have ${label}.`
              : `${label} is not signed in. Start again.`,
        };
      const seen = await look(sandbox, login, false);
      signal.throwIfAborted();
      // One that worked before stays.
      if (seen.state === "ended")
        return { account: null, problem: `${label} did not accept this sign-in.` };
      const e = this.#take({
        connectionId,
        tool,
        serial: randomBytes(12).toString("base64url"),
        ended: false,
        doubt: true,
        id: null,
        account: null,
        until: null,
        problem: null,
        checkedAt: null,
        lentTo: null,
        login,
      });
      this.#learn(e, seen, "");
      await this.#save(e);
      info("Signed in to a plan", { plan: connectionId, tool });
      this.#in.changed?.();
      return seen.state === "unknown"
        ? { account: null, problem: "Shift could not check this sign-in yet. It tries again." }
        : { account: e.account, problem: e.problem };
    });
    return this.#track(work).finally(() => {
      if (this.#terminals.get(connectionId) === mine) this.#terminals.delete(connectionId);
    });
  }

  /** The hub says that these are over: nobody has them any more, and the vendor hears of it too. */
  async forget(serials: readonly string[]): Promise<void> {
    for (const e of this.#entries.values()) {
      if (!serials.includes(e.serial)) continue;
      this.#entries.delete(e.connectionId);
      await rm(this.#path(e.connectionId), { force: true });
      info("Signed out of a plan", { plan: e.connectionId, tool: e.tool });
      // The job that has a copy goes on with it.
      if (e.lentTo) this.#leaving.add(e.serial);
      else void this.#track(this.#signOut(e.tool, e.login));
      this.#in.changed?.();
    }
  }
  async #signOut(tool: PlanTool, login: string) {
    const { signOut } = logins[tool];
    if (!signOut || !login || this.#stop.signal.aborted) return;
    await this.#within(tool, async (sandbox) => {
      await place(sandbox, tool, login);
      await sandbox.run(["sh", "-c", signOut], {
        cwd: sandbox.paths.root,
        timeoutMs: 60_000,
        env: quiet,
      });
    }).catch((error) => warn("Could not sign out at the vendor", { tool, error: reason(error) }));
  }

  /** The hub does not know this machine any more. */
  async clear(): Promise<void> {
    await this.forget([...this.#entries.values()].map((e) => e.serial));
    await this.#settled();
  }
  /** Lets what asks a vendor right now end: it may have the only copy of a new token. */
  async close(): Promise<void> {
    this.#stop.abort(new Error("The node stopped."));
    await this.#settled();
  }
  async #settled() {
    await Promise.race([Promise.all(this.#working), sleep(60_000, undefined, { ref: false })]);
  }
}

/** Connects a person to a program in a sandbox as a terminal does. Returns how it ended. */
async function converse(
  sandbox: Sandbox,
  program: string,
  { typed, out }: { typed: Readable; out: Writable },
  signal: AbortSignal,
): Promise<number> {
  const { rows, cols } = signInTerminal;
  const [file, ...args] = sandbox.command([
    "env",
    "TERM=xterm-256color",
    ...Object.entries(quiet).map(([k, v]) => `${k}=${v}`),
    "script",
    "-qefc",
    `stty rows ${rows} cols ${cols}; exec ${program}`,
    "/dev/null",
  ]);
  const child = spawn(file!, args, {
    env: plainEnvironment(),
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const stop = () => killGroup(child);
  signal.addEventListener("abort", stop, { once: true });
  child.stdin.on("error", () => {});
  typed.pipe(child.stdin);
  try {
    const ended = new Promise<number>((resolve, reject) =>
      child.once("error", reject).once("close", (code) => resolve(code ?? 1)),
    );
    await pipeline(child.stdout, out, { end: false }).catch(stop);
    const code = await ended;
    signal.throwIfAborted();
    return code;
  } finally {
    signal.removeEventListener("abort", stop);
    typed.unpipe(child.stdin);
  }
}
