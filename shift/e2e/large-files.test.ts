import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { profile } from "@lictory/shift-hub/db/schema";
import { saveConnection } from "@lictory/shift-hub/domain/connections";
import { updateProject } from "@lictory/shift-hub/domain/projects";
import { folder, git, serve } from "@lictory/shift-node/test/host";
import { largeFiles, pointerTo } from "@lictory/shift-node/test/lfs";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, test } from "vitest";
import { completed } from "./drills.ts";
import { openFactory } from "./world.ts";

/** The engine image, from `node deploy/engine/build.ts`. It has git-lfs, which this machine may not. */
const image = process.env.SHIFT_E2E_IMAGE;

describe.skipIf(!image)("large files and submodules", async () => {
  if (!image) return;
  const factory = await openFactory(30);
  const tag = `lictory-shift-e2e-lfs:${process.pid}`;
  execFileSync("docker", ["build", "--quiet", "--tag", tag, "-"], {
    input: `FROM ${image}\nCOPY --chmod=0444 <<'AGENT' /opt/agent.mjs\n${readFileSync(new URL("agent.mjs", import.meta.url), "utf8")}\nAGENT\n`,
    stdio: ["pipe", "ignore", "pipe"],
  });
  afterAll(() => void execFileSync("docker", ["rmi", "--force", tag]));

  test("an agent works with the files themselves, and what it adds reaches the host's storage", async () => {
    // A code host with a repository, and its storage behind it.
    const store = await largeFiles();
    const token = randomBytes(16).toString("hex");
    const dir = folder();
    const served = await serve(
      dir,
      { username: "x-access-token", password: token },
      undefined,
      store.answer,
    );
    const seed = join(dir, "seed");
    const bare = join(dir, "acme/host.git");
    git(dir, "init", "--quiet", "--initial-branch=main", seed);
    const old = store.add(randomBytes(2_000_000));
    const lost = pointerTo("the host lost it");
    writeFileSync(join(seed, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    writeFileSync(join(seed, "old.bin"), old.text);
    writeFileSync(join(seed, "lost.bin"), lost.text);
    writeFileSync(
      join(seed, ".gitmodules"),
      ["public https://github.com/octocat/Hello-World.git", "beside ../beside.git"]
        .map((line) => line.split(" "))
        .map(([name, url]) => `[submodule "${name}"]\n\tpath = lib/${name}\n\turl = ${url}\n`)
        .join(""),
    );
    git(seed, "add", "--all");
    for (const name of ["public", "beside"])
      git(
        seed,
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,7fd1a60b01f91b314f59955a4e4d4e80d8edf11d,lib/${name}`,
      );
    git(seed, "commit", "--quiet", "--message", "Start");
    git(dir, "clone", "--quiet", "--bare", seed, bare);

    const { hub, org } = factory;
    const base = new URL(served.url).origin;
    const connection = await saveConnection(hub, org.owner, {
      kind: "github",
      name: "Host",
      config: { baseUrl: base },
      secret: token,
    });
    await updateProject(hub, org.owner, org.project.id, {
      name: org.project.name,
      key: org.project.key,
      defaultProfileId: org.profileId,
      repository: {
        connectionId: connection.id,
        fullName: "acme/host",
        cloneUrl: `${base}/acme/host.git`,
      },
    });
    await hub.db
      .update(profile)
      .set({ command: ["node", "/opt/agent.mjs"] })
      .where(eq(profile.id, org.profileId));
    await factory.node("node", {
      SHIFT_NODE_ISOLATION: "container",
      DOCKER_HOST: execFileSync(
        "docker",
        ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
        { encoding: "utf8" },
      ).trim(),
      SHIFT_NODE_IMAGE: tag,
      SHIFT_NODE_MEMORY_MB: "1500",
      SHIFT_NODE_CPUS: "2",
    });
    const { id } = await factory.start([
      { run: "sha256sum old.bin; git status --porcelain; ls lib/public lib/beside" },
      { run: "head -c 1500000 /dev/urandom > new.bin; sha256sum new.bin" },
      { commit: "Add a large file" },
      { run: "head -c 1000 /dev/urandom > left.bin" },
    ]);
    const job = await completed(factory, id);
    const events = await factory.events(id);
    const said = events
      .filter((e) => e.type === "message")
      .map((e) => String(e.data.text))
      .join("\n");
    const problems = events.filter((e) => e.type === "error").map((e) => String(e.data.message));
    expect(problems).toEqual([
      expect.stringContaining("Not here."),
      expect.stringContaining("lib/beside"),
    ]);
    expect(said).toContain(`${old.oid}  old.bin`);
    expect(said).not.toMatch(/^ ?[MAD] /m);
    expect(said).toContain("README");

    const added = said.match(/([0-9a-f]{64}) {2}new\.bin/)![1]!;
    expect(store.files.get(added)).toHaveLength(1_500_000);
    expect(git(bare, "show", `${job.change.branch}:new.bin`)).toContain(added);
    const left = git(bare, "show", `${job.change.branch}:left.bin`).match(/sha256:(\w+)/)![1]!;
    expect(store.files.get(left)).toHaveLength(1000);
    // The storage's own signature stayed with the hub, and the host's token too.
    for (const { headers } of store.seen) expect(headers.authorization).toBeUndefined();
  });
});
