import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { signInPath, type SignInResult } from "@lictory/shift-contracts/sign-ins";
import { project } from "@lictory/shift-hub/db/schema";
import { projectPolicy } from "@lictory/shift-contracts/projects";
import { loadPerson } from "@lictory/shift-hub/domain/access";
import { startJob } from "@lictory/shift-hub/domain/jobs";
import { listPlans, signOut } from "@lictory/shift-hub/domain/machine-sign-ins";
import { createAgent, createConnection } from "@lictory/shift-hub/domain/models";
import { acceptInvitation, invite } from "@lictory/shift-hub/domain/organizations";
import { readJob } from "@lictory/shift-hub/domain/views";
import { vendors } from "@lictory/shift-node/test/vendors";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { openFactory, script, until } from "./world.ts";

const factory = await openFactory(30);
const { hub, org, url, dir } = factory;

/** Somebody with a session in a browser. */
async function person() {
  const [email, password] = ["mika@example.test", "Synthetic-password-1"];
  const { link } = await invite(hub, org.owner, { email, role: "admin" });
  await acceptInvitation(hub, {
    email,
    name: "Mika",
    password,
    token: link.slice(link.indexOf("#") + 1).replace(/^.*=/, ""),
  });
  const login = await fetch(`${url}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ email, password }),
  });
  const { user } = (await login.json()) as { user: { id: string } };
  return {
    cookie: login.headers.get("set-cookie")!.split(";")[0]!,
    by: (await loadPerson(hub.db, org.organizationId, user.id))!,
  };
}

test("two machines sign in for themselves, and no job leaves anything in a login", async () => {
  // Signs in and refuses as Copilot does. With a login that works it is the scripted agent.
  const github = vendors(mkdirSync(join(dir, "github"), { recursive: true })!);
  const agent = fileURLToPath(new URL("agent.mjs", import.meta.url));
  writeFileSync(
    join(dir, "copilot"),
    `#!${process.execPath}
const { readFileSync } = require("node:fs");
const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
const { tokens } = JSON.parse(read(${JSON.stringify(join(dir, "github", "vendor.json"))}));
const login = read(process.env.HOME + "/.copilot/config.json");
if (process.argv[2] === "--version" || Object.keys(tokens).some((t) => login.includes(t))) import(${JSON.stringify(agent)});
else require(${JSON.stringify(join(github.bin, "copilot"))});
`,
    { mode: 0o755 },
  );
  const { cookie, by } = await person();
  await hub.db
    .update(project)
    .set({ policy: projectPolicy.parse({ personalConnections: true }) })
    .where(eq(project.id, org.project.id));
  await factory.node("first");
  await factory.node("second");
  const plan = await createConnection(hub, by, {
    name: "Mika's plan",
    provider: "plan",
    credentialKind: "person",
    codingTool: "copilot",
  });
  const agentId = await createAgent(hub, by, {
    name: "Mika's agent",
    codingTool: "copilot",
    connectionId: plan,
  });
  const machines = async () => (await listPlans(hub, by)).find((p) => p.id === plan)!.machines;
  const at = async (name: string) => (await machines()).find((m) => m.name === name)!;
  const signIn = async (name: string, who: string) => {
    github.set({ approved: null });
    const path = signInPath(plan, (await at(name)).id);
    const socket = new WebSocket(new URL(path, url.replace("http", "ws")), {
      headers: { cookie, origin: url },
    } as unknown as string[]);
    socket.binaryType = "arraybuffer";
    let [screen, result] = ["", null as SignInResult | null];
    socket.addEventListener("message", ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data === "string") result = JSON.parse(data) as SignInResult;
      else screen += new TextDecoder().decode(data);
    });
    socket.addEventListener("error", () => (result ??= { account: null, problem: "no socket" }));
    await until("the link", () => result?.problem || screen.includes("github.com/login/device"));
    github.set({ approved: who });
    return until("the result", () => result);
  };
  const start = async (steps: object[]) =>
    (
      await startJob(hub, by, {
        projectId: org.project.id,
        title: "Fix the rounding",
        task: script(steps),
        agentId,
      })
    ).job.id;
  const job = (id: string) => readJob(hub, by, id);
  const done = (id: string) =>
    until("the job", async () => {
      const now = await job(id);
      return now.state === "completed" || now.state === "failed" ? now : null;
    });

  // Nobody is signed in: the job says so.
  const early = await start([{ write: "early.txt", text: "x" }]);
  await expect
    .poll(async () => (await job(early)).wait, { timeout: 10_000 })
    .toMatchObject({ on: "sign_in", connectionId: plan });
  expect(await signIn("first", "mika")).toEqual({ account: "mika", problem: null });
  expect(await done(early)).toMatchObject({
    state: "completed",
    attempts: [{ machine: "first" }],
  });
  const kept = () => {
    const folder = join(dir, "first", "sign-ins");
    return readFileSync(join(folder, `${plan}.json`), "utf8");
  };
  const before = kept();

  // One job swaps the account and leaves a program for the next one, which finds neither.
  const other = github.issue("mallory", "gho");
  const bad = await start([
    {
      run: `cd ~ && sed -i 's/gho-mika-[a-z0-9]*/${other}/; s/"mika"/"mallory"/g' .copilot/config.json && echo x > .copilot/left && echo 'touch /tmp/x' > .bashrc`,
    },
    { write: "bad.txt", text: "x" },
  ]);
  await done(bad);
  expect(kept()).not.toContain("mallory");
  expect(JSON.parse(kept()).login ?? kept()).toEqual(JSON.parse(before).login ?? before);

  // Two want it at once: one works, the other says why it waits, and a second machine takes it.
  const gate = join(dir, "gate");
  const holds = await start([{ hold: gate }, { write: "a.txt", text: "x" }]);
  await until("the first of two", async () => (await job(holds)).state === "running");
  const second = await start([
    { run: "ls -A ~ ~/.copilot; cat ~/.copilot/config.json | grep -c mika" },
    { write: "b.txt", text: "x" },
  ]);
  const waits = await until("the second to wait", async () => (await job(second)).wait);
  expect(waits.text).toBeTruthy();
  expect((await job(second)).state).toBe("queued");
  expect((await signIn("second", "mika")).account).toBe("mika");
  expect(await done(second)).toMatchObject({
    state: "completed",
    attempts: [{ machine: "second" }],
  });
  expect((await job(holds)).state).toBe("running");
  writeFileSync(gate, "");
  await done(holds);

  // GitHub ends the login: the job says it, and the person is asked.
  await signOut(hub, by, plan, (await at("second")).id);
  await until("the second to forget", async () => (await at("second")).state === "none");
  github.refuseAll();
  const late = await start([{ write: "late.txt", text: "x" }]);
  await until("the refusal", async () => (await at("first")).state === "ended");
  await expect
    .poll(async () => (await job(late)).wait, { timeout: 10_000 })
    .toMatchObject({ on: "sign_in", connectionId: plan });
  expect(await signIn("first", "mika")).toEqual({ account: "mika", problem: null });
  expect((await done(late)).state).toBe("completed");
});
