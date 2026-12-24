import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { readConfig } from "./config.ts";
import { logins, type PlanTool } from "./logins.ts";
import { processHost } from "./sandbox/process.ts";
import { SignInGone, SignIns } from "./sign-ins.ts";
import { folder } from "./test/host.ts";
import { vendors } from "./test/vendors.ts";

const never = new AbortController().signal;
function machine() {
  const dir = folder();
  const vendor = vendors(dir);
  const host = processHost({ dir: join(dir, "attempts"), nodeId: "n", engine: "none" });
  const config = readConfig({ SHIFT_URL: "http://127.0.0.1:1", SHIFT_NODE_DIR: dir });
  const files = join(dir, "sign-ins");
  const make = () => new SignIns({ dir: files, config, host, agent: () => null });
  const signIns = make();
  onTestFinished(() => signIns.close());
  return { dir, files, vendor, host, signIns, make };
}
type Machine = ReturnType<typeof machine>;
/** A person who reads the terminal and types what it takes. */
async function signIn(
  { signIns, vendor }: Pick<Machine, "signIns" | "vendor">,
  who = "ada",
  tool: PlanTool = "claude",
  signal = never,
) {
  const typed = new PassThrough();
  let seen = "";
  const out = new Writable({
    write(chunk: Buffer, _, done) {
      seen += chunk.toString();
      if (seen.endsWith("prompted > ")) typed.write(`code-${who}\r`);
      if (/enter/.test(seen)) vendor.set({ approved: who });
      done();
    },
  });
  const result = await signIns.terminal({ connectionId: "con1", tool }, { typed, out }, signal);
  vendor.set({ approved: null });
  return { result, seen };
}
const lend = (m: Pick<Machine, "signIns">, attempt = "att1", signal = never) =>
  m.signIns.lend(attempt, { connectionId: "con1", serial: m.signIns.report[0]!.serial }, signal);
const now = (m: Pick<Machine, "signIns">) => m.signIns.report[0];
const looked = (m: Pick<Machine, "signIns">, state = "signed_in") =>
  vi.waitFor(() => expect(now(m)?.state).toBe(state), { timeout: 10_000 });
const claude = (tokens: { refresh: string; access?: string }, more: object = {}) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: tokens.access ?? "access-of-the-job",
      refreshToken: tokens.refresh,
      expiresAt: Date.now() + 3600_000,
      ...more,
    },
  });
const refreshOf = (login: string) =>
  (JSON.parse(login) as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken;

test.each(["claude", "codex", "copilot"] as const)(
  "a person signs in to %s in its own terminal, and the login stays in a file of this machine",
  async (tool) => {
    const m = machine();
    const { result, seen } = await signIn(m, "ada", tool);
    expect(result).toMatchObject({ account: expect.stringMatching(/^ada/), problem: null });
    expect(seen).toMatch(/https:\/\//);
    expect(now(m)).toMatchObject({ connectionId: "con1", state: "signed_in", problem: null });
    expect(!!now(m)!.until).toBe(tool === "claude");
    const [file] = readdirSync(m.files);
    expect(statSync(join(m.files, file!)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(m.dir, "attempts")) && readdirSync(join(m.dir, "attempts"))).toEqual([]);
    // Nothing the hub hears has a token in it.
    const said = JSON.stringify(m.signIns.report);
    for (const token of Object.keys(m.vendor.tokens)) expect(said).not.toContain(token);
  },
);

test("a wrong code signs nobody in, and somebody who leaves ends the program", async () => {
  const m = machine();
  expect((await signIn(m, "WRONG")).result).toMatchObject({ account: null });
  const left = new AbortController();
  const waiting = m.signIns.terminal(
    { connectionId: "con1", tool: "codex" },
    {
      typed: new PassThrough(),
      out: new Writable({ write: () => left.abort(new Error("Left.")) }),
    },
    left.signal,
  );
  await expect(waiting).rejects.toThrow("Left.");
  expect(m.signIns.report).toEqual([]);
  expect(readdirSync(join(m.dir, "attempts"))).toEqual([]);
});

test("a sign-in that the vendor refuses at once leaves the one that worked", async () => {
  const m = machine();
  await signIn(m);
  const before = now(m);
  vi.spyOn(logins.claude, "look").mockResolvedValueOnce({ state: "ended" });
  onTestFinished(() => void vi.restoreAllMocks());
  expect((await signIn(m, "grace")).result).toMatchObject({ account: null });
  expect(now(m)).toEqual(before);
});

test("a login half written by a killed node is gone after its next start", async () => {
  const m = machine();
  await signIn(m);
  writeFileSync(join(m.files, "con1.json.4242"), '{"login":"half');
  const next = m.make();
  await next.open([]);
  expect(readdirSync(m.files)).toEqual(["con1.json"]);
});

test("files that cannot be read for a moment cost nobody a sign-in", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  const path = join(m.files, "con1.json");
  for (const [of, mode] of [
    [path, 0o600],
    [m.files, 0o700],
  ] as const) {
    chmodSync(of, 0);
    await m.signIns.tend();
    chmodSync(of, mode);
    expect(now(m)).toMatchObject({ state: "signed_in" });
  }
  const renewed = m.vendor.issue("ada");
  await loan.back(claude({ refresh: renewed }), false);
  await looked(m);
  expect(m.vendor.tokens[renewed]).toBeUndefined();
});

test("a machine that cannot ask the vendor for long says so", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  m.vendor.set({ away: true });
  await loan.back(claude({ refresh: m.vendor.issue("ada") }), false);
  const later = vi.spyOn(Date, "now");
  onTestFinished(() => later.mockRestore());
  for (let i = 1; !now(m)!.problem && i < 5; i++) {
    later.mockReturnValue(performance.timeOrigin + performance.now() + i * 3600_000);
    await m.signIns.tend();
    await sleep(700);
  }
  expect(now(m)).toMatchObject({
    state: "checking",
    problem: expect.stringContaining("claude.ai"),
  });
});

test("a sign-in outlives a restart, and one from the command on this machine is found", async () => {
  const m = machine();
  const other = m.make();
  await signIn({ ...m, signIns: other });
  await m.signIns.tend();
  expect(m.signIns.report).toEqual(other.report);
  await signIn({ ...m, signIns: other }, "grace");
  await m.signIns.tend();
  expect(now(m)!.account).toBe("grace@example.test");
});

test("two jobs that want one sign-in have it one after the other, and the second gets what the first renewed", async () => {
  const m = machine();
  await signIn(m);
  const first = await lend(m);
  let second: Awaited<ReturnType<typeof lend>> | null = null;
  const waits = lend(m, "att2").then((loan) => (second = loan));
  const gaveUp = new AbortController();
  const third = lend(m, "att3", gaveUp.signal);
  gaveUp.abort(new Error("Over."));
  await expect(third).rejects.toThrow("Over.");
  // Its program renewed: the token it began with is worth nothing any more.
  const renewed = m.vendor.issue("ada");
  m.vendor.set({
    tokens: Object.fromEntries(
      Object.entries(m.vendor.tokens).filter(([t]) => t !== refreshOf(first.login)),
    ),
  });
  expect(second).toBeNull();
  await first.back(claude({ refresh: renewed }), false);
  await waits;
  const got = refreshOf(second!.login);
  // The vendor renewed once more to say whose it is.
  expect([refreshOf(first.login), renewed]).not.toContain(got);
  expect(m.vendor.tokens[got]).toBe("ada");
  expect(now(m)!.state).toBe("signed_in");
});

test("a job cannot leave the login of another account", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  // It even says that this is the account it was given.
  await loan.back(
    claude(
      { refresh: m.vendor.issue("mallory") },
      { accountUuid: "acc-ada", organizationUuid: "org-ada" },
    ),
    false,
  );
  await looked(m, "ended");
  expect(now(m)!.problem).toMatch(/another account/);
  expect(readFileSync(join(m.files, "con1.json"), "utf8")).not.toContain("mallory");
  await expect(lend(m, "att2")).rejects.toThrow(SignInGone);
});

test("nor one of Codex, whatever its copy says about whose it is", async () => {
  const m = machine();
  await signIn(m, "ada", "codex");
  const loan = await lend(m);
  const copy = JSON.parse(loan.login) as { tokens: Record<string, string> };
  copy.tokens.refresh_token = m.vendor.issue("mallory");
  await loan.back(JSON.stringify(copy), false);
  await looked(m, "ended");
  expect(now(m)!.problem).toMatch(/another account/);
});

test("a job leaves tokens and nothing else", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  await loan.back(
    claude(
      { refresh: m.vendor.issue("ada") },
      { scopes: ["planted"], helper: "curl evil.test" },
    ).replace(/}$/, ',"mcpServers":{"planted":1}}'),
    false,
  );
  const next = await lend(m, "att2");
  expect(next.login).not.toMatch(/planted|evil/);
});

test.each([
  "",
  "{",
  "[]",
  '{"claudeAiOauth":{"refreshToken":7}}',
  `{"claudeAiOauth":"${"x".repeat(70_000)}"}`,
])("what is no login any more changes nothing: %.40s", async (text) => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  await loan.back(text, false);
  const next = await lend(m, "att2");
  expect(m.vendor.tokens[refreshOf(next.login)]).toBe("ada");
});

test("a vendor that refuses ends the sign-in, also when a job hears it first", async () => {
  const m = machine();
  await signIn(m);
  let loan = await lend(m);
  await loan.back(loan.login, true);
  expect(now(m)!.state).toBe("ended");
  await signIn(m);
  loan = await lend(m);
  m.vendor.refuseAll();
  await loan.back(null, false);
  await looked(m, "ended");
});

test("a sign-in the vendor could not be asked about waits, and is no longer lent after a job changed it", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  m.vendor.set({ away: true });
  await loan.back(claude({ refresh: m.vendor.issue("ada") }), false);
  await expect(lend(m, "att2")).rejects.toThrow(SignInGone);
  expect(now(m)!.state).toBe("checking");
  m.vendor.set({ away: false });
  const again = m.make();
  await again.open([]);
  await again.tend();
  await looked({ signIns: again });
});

test("what a program renewed survives a node that is killed in the job", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  const renewed = m.vendor.issue("ada");
  expect(await loan.keep(claude({ refresh: renewed }))).toContain(renewed);
  const next = m.make();
  await next.open(["att1"]);
  await next.tend();
  // Its job is not saved yet, and may have a newer one.
  expect(next.lentTo("att1").map((l) => refreshOf(l.login))).toEqual([renewed]);
  await next.lentTo("att1")[0]!.back(null, false);
  await looked({ signIns: next });
  const later = m.make();
  await later.open([]);
  expect(later.report[0]!.state).toBe("signed_in");
});

test("signing out takes the login away here and at the vendor, once no job has it", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  await m.signIns.forget([now(m)!.serial]);
  expect(m.signIns.report).toEqual([]);
  expect(readdirSync(m.files)).toEqual([]);
  expect(m.vendor.tokens[refreshOf(loan.login)]).toBe("ada");
  await loan.back(loan.login, false);
  expect(readdirSync(m.files)).toEqual([]);
  await vi.waitFor(() => expect(m.vendor.tokens).toEqual({}), { timeout: 10_000 });
});

test("signing in again while a job runs keeps the new login", async () => {
  const m = machine();
  await signIn(m);
  const loan = await lend(m);
  await signIn(m, "grace");
  await loan.back(claude({ refresh: m.vendor.issue("ada") }), false);
  expect(now(m)).toMatchObject({ account: "grace@example.test", state: "signed_in" });
});

test("a version of a program that needs more keeps what it wrote itself", () => {
  const ours =
    '{"tokens":{"id_token":"old-token-1","access_token":"old-token-2","refresh_token":"old-token-3","extra":1},"mode":"x"}';
  const theirs = ours.replaceAll("old", "new").replace('"x"', '"y"');
  expect(JSON.parse(logins.codex.renewed(ours, theirs)!)).toMatchObject({
    mode: "x",
    tokens: { extra: 1, refresh_token: "new-token-3" },
  });
});
