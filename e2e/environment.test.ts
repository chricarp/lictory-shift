import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { project } from "@lictory/shift-hub/db/schema";
import {
  deleteProjectSecret,
  putProjectSecret,
  saveEnvironment,
} from "@lictory/shift-hub/domain/environment";
import { messageJob } from "@lictory/shift-hub/domain/jobs";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, test } from "vitest";
import { completed } from "./drills.ts";
import { openFactory, script, until } from "./world.ts";

/** The engine image, from `node deploy/engine/build.ts`. */
const image = process.env.SHIFT_E2E_IMAGE;

describe.skipIf(!image)("a job has what its project puts around it", async () => {
  if (!image) return;
  const factory = await openFactory(12);
  const { hub, org } = factory;
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  const agent = `COPY --chmod=0444 <<'AGENT' /opt/agent.mjs\n${readFileSync(new URL("agent.mjs", import.meta.url), "utf8")}\nAGENT\nCOPY --chmod=0755 <<'SCRIPT' /usr/local/bin/copilot\n#!/bin/sh\nexec node /opt/agent.mjs "$@"\nSCRIPT\n`;
  const build = (tag: string, file: string) =>
    execFileSync("docker", ["build", "--quiet", "--tag", tag, "-"], {
      input: file,
      stdio: ["pipe", "ignore", "pipe"],
    });
  // Older than Shift's own system, with another user and without Node.
  const own = `lictory-shift-e2e-own:${process.pid}`;
  const usual = `lictory-shift-e2e-usual:${process.pid}`;
  // Its volume is one more place a job can write to.
  build(
    usual,
    `FROM ${image}\nUSER root\nRUN mkdir -m 0777 /kept\nVOLUME /kept\nUSER 10001\n${agent}`,
  );
  build(
    own,
    `FROM ubuntu:22.04\nRUN apt-get update && apt-get install -y --no-install-recommends git postgresql-client\nRUN useradd someone\nUSER someone\nENTRYPOINT ["/bin/false"]\n${agent}`,
  );
  // A machine that trusts its company's own authority passes it on, also into an image that has none.
  const company = mkdtempSync(join(tmpdir(), "shift-ca-"));
  execFileSync(
    "openssl",
    `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=Acme -keyout ${company}/key -out ${company}/ca.pem`.split(
      " ",
    ),
    { stdio: "ignore" },
  );
  const node = await factory.node("first", {
    NODE_EXTRA_CA_CERTS: join(company, "ca.pem"),
    SHIFT_NODE_ISOLATION: "container",
    DOCKER_HOST: docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}"),
    SHIFT_NODE_IMAGE: usual,
    SHIFT_NODE_MEMORY_MB: "1500",
    SHIFT_NODE_CPUS: "2",
  });
  const { nodeId } = JSON.parse(readFileSync(`${node.home}/node.json`, "utf8")) as {
    nodeId: string;
  };
  const mine = `label=sh.lictory.shift.node=${nodeId}`;
  const tools = `lictory-shift-tools-${docker("image", "inspect", "--format={{.Id}}", usual).slice(7, 23)}`;
  afterAll(() => {
    rmSync(company, { recursive: true, force: true });
    const made = docker("image", "ls", "--quiet", "--filter", mine).split("\n").filter(Boolean);
    docker("rmi", "--force", usual, own, ...made);
    execFileSync("docker", ["volume", "rm", "--force", tools]);
  });
  const gone = () =>
    until("the containers to go", () => !docker("ps", "-aq", "--filter", mine), 30_000);
  const said = async (id: string, type = "message") =>
    (await factory.events(id))
      .filter((e) => e.type === type)
      .map((e) => String(e.data.text ?? e.data.message))
      .join("\n");
  const change = (what: object) => saveEnvironment(hub, org.owner, org.project.id, what);

  test("its image, a database and its secrets, each where it belongs", async () => {
    await change({
      image: own,
      services: [
        {
          kind: "postgres",
          port: 5544,
          environment: { PGPORT: "5544", POSTGRES_USER: "ada", POSTGRES_DB: "shop" },
        },
      ],
    });
    await putProjectSecret(hub, org.owner, org.project.id, "NPM_TOKEN", {
      value: "token-for-setup-only",
      scope: "setup",
    });
    await putProjectSecret(hub, org.owner, org.project.id, "API_KEY", {
      value: "key-for-the-agent-too",
      scope: "agent",
    });
    await hub.db
      .update(project)
      .set({
        setupCommand:
          'psql "$DATABASE_URL" -c "create table made_in_setup ()" && echo "length ${#NPM_TOKEN}" && [ ! -e broken ]',
      })
      .where(eq(project.id, org.project.id));
    const { id } = await factory.start([
      { run: "grep VERSION_ID /etc/os-release; whoami; id -u; touch /usr/x" },
      {
        run: "psql -At -c \"select 'found ' || relname from pg_class where relname = 'made_in_setup'\"",
      },
      { run: "echo setup=${#NPM_TOKEN} agent=${#API_KEY}; echo $API_KEY" },
      { write: "done.txt", text: "done" },
      { write: "broken", text: "for the next setup" },
    ]);
    // The first job on a machine fills its shared tools: 25 s alone, over a minute under load.
    const job = await completed(factory, id, 150_000);
    expect(factory.file(job.change.branch, "done.txt")).toBe("done");
    const talk = await said(id);
    expect(talk).toContain('VERSION_ID="22.04"');
    expect(talk).toContain("shift\n10001");
    expect(talk).toContain("Read-only file system");
    expect(talk).toContain("found made_in_setup");
    expect(talk).toContain("setup=0 agent=21");
    const log = JSON.stringify(await factory.events(id));
    expect(log).toContain("length 20");
    expect(log).not.toContain("key-for-the-agent-too");
    expect(log).not.toContain("token-for-setup-only");
    await gone();

    // With a secret for setup, the work is not there yet when it runs.
    const goOn = async (word: string) => {
      const steps = [{ run: "cat broken" }, { say: word }];
      await messageJob(hub, org.owner, id, `Go on.\n\n${script(steps)}`);
      await until("the next turn", async () => (await said(id)).includes(word), 100_000);
    };
    await goOn("Went on.");
    expect(await said(id)).toContain("for the next setup");
    expect(await said(id, "error")).toBe("");
    await completed(factory, id);
    await gone();

    // Without one it fails after it made the table, so the second try needs a database without one.
    await deleteProjectSecret(hub, org.owner, org.project.id, "NPM_TOKEN");
    await goOn("Again.");
    expect(await said(id, "error")).toContain("so it runs on the base branch");
    await completed(factory, id);
    await gone();
  });

  test("a secret for setup that setup leaves anywhere keeps the agent from starting", async () => {
    await change({});
    await putProjectSecret(hub, org.owner, org.project.id, "NPM_TOKEN", {
      value: "token-for-setup-only",
      scope: "setup",
    });
    for (const file of ["/shift/home/.npmrc", "/tmp/npm.log", "/dev/shm/left", "/kept/left"]) {
      await hub.db
        .update(project)
        .set({ setupCommand: `echo "token=$NPM_TOKEN" > ${file}` })
        .where(eq(project.id, org.project.id));
      const { id } = await factory.start([{ say: "Never." }]);
      const job = await until("the job to fail", async () => {
        const now = await factory.job(id);
        return now.state === "failed" && now;
      });
      expect(job.cause).toBe("setup");
      expect(job.error).toContain(`NPM_TOKEN in ${file.replace("/shift/home", "~")}`);
      expect(await said(id)).not.toContain("Never.");
    }
    await deleteProjectSecret(hub, org.owner, org.project.id, "NPM_TOKEN");
    await hub.db.update(project).set({ setupCommand: null }).where(eq(project.id, org.project.id));
  }, 300_000);

  test("a service that ends, and an image that cannot work, say so", async () => {
    await change({ services: [{ kind: "image", image: own, port: 9 }] });
    const ends = await factory.start([{ say: "Never." }]);
    const failed = async (id: string) =>
      until("the job to fail", async () => {
        const job = await factory.job(id);
        return job.state === "failed" && job;
      });
    expect((await failed(ends.id)).error).toMatch(/service .* ended/);
    await change({ image: "registry.invalid/team/none:1" });
    const none = await factory.start([{ say: "Never." }]);
    expect((await failed(none.id)).error).toContain("registry.invalid/team/none:1");
  });

  test("the image of the repository's dev container is used, or else Shift's", async () => {
    await change({});
    await hub.db.update(project).set({ setupCommand: null }).where(eq(project.id, org.project.id));
    const name = async (image: string) => {
      factory.commit({ ".devcontainer/devcontainer.json": `{ "image": "${image}" } // ours` });
      const { id } = await factory.start([{ run: "grep VERSION_ID /etc/os-release" }]);
      await completed(factory, id, 150_000);
      return id;
    };
    // As a clean-up of Docker does. The next job puts it back.
    // The machine looks at its image now and then, which takes the volume for a moment.
    await until("the tools to be free", () => {
      try {
        return docker("volume", "rm", tools);
      } catch {
        return null;
      }
    });
    expect(await said(await name(own))).toContain("22.04");
    const fallen = await name("registry.invalid/none:1");
    expect(await said(fallen)).toContain('VERSION_ID="13"');
    expect(await said(fallen, "error")).toContain("registry.invalid/none:1");
  });
});
