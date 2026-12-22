import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { profile } from "@lictory/shift-hub/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, test } from "vitest";
import { checkpointed, completed, heldBy } from "./drills.ts";
import { openFactory, until } from "./world.ts";

/** The engine image, from `node deploy/engine/build.ts`. */
const image = process.env.SHIFT_E2E_IMAGE;

describe.skipIf(!image)("in containers", async () => {
  if (!image) return;
  const factory = await openFactory(12);
  const docker = (...args: string[]) =>
    execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const tag = `lictory-shift-e2e:${process.pid}`;
  execFileSync("docker", ["build", "--quiet", "--tag", tag, "-"], {
    input: `FROM ${image}\nCOPY --chmod=0444 <<'AGENT' /opt/agent.mjs\n${readFileSync(new URL("agent.mjs", import.meta.url), "utf8")}\nAGENT\n`,
    stdio: ["pipe", "ignore", "pipe"],
  });
  await factory.hub.db
    .update(profile)
    .set({ command: ["node", "/opt/agent.mjs"] })
    .where(eq(profile.id, factory.org.profileId));
  const settings = {
    SHIFT_NODE_ISOLATION: "container",
    // The node's home is not this user's, where the client keeps its settings.
    DOCKER_HOST: docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}"),
    SHIFT_NODE_IMAGE: tag,
    SHIFT_NODE_MEMORY_MB: "1500",
    SHIFT_NODE_CPUS: "2",
  };
  const homes: string[] = [];
  const mine = (home: string) =>
    `label=sh.lictory.shift.node=${(JSON.parse(readFileSync(join(home, "node.json"), "utf8")) as { nodeId: string }).nodeId}`;
  const left = (home: string) =>
    [
      ...docker("ps", "--all", "--quiet", "--filter", mine(home)).split("\n"),
      ...docker("volume", "ls", "--quiet", "--filter", mine(home)).split("\n"),
      ...docker("network", "ls", "--quiet", "--filter", mine(home)).split("\n"),
    ].filter(Boolean);
  const cleared = (home: string) => until("the sandboxes to go", () => !left(home).length, 30_000);
  afterAll(async () => {
    // Only a failed test leaves any.
    for (const home of homes)
      await until("the leftovers to go", () => {
        const all = (...args: string[]) =>
          docker(...args, "--quiet", "--filter", mine(home))
            .split("\n")
            .filter(Boolean);
        try {
          for (const id of all("ps", "--all")) docker("rm", "--force", "--volumes", id);
          for (const id of all("volume", "ls")) docker("volume", "rm", id);
          for (const id of all("network", "ls")) docker("network", "rm", id);
          return true;
        } catch {
          return false;
        }
      });
    docker("rmi", "--force", tag);
  });

  test("a confined job publishes its work, and a killed node's job goes on in a new container", async () => {
    const node = await factory.node("first", settings);
    homes.push(node.home);
    const said = (
      await factory.start([
        { run: "id -u; grep -E '^(CapEff|NoNewPrivs|Seccomp):' /proc/self/status" },
        { run: `touch /opt/x /etc/x /root/x; ls /var/run/docker.sock; ls ${factory.dir}` },
        { run: "cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max" },
        { run: "for i in 1 2; do curl -s http://169.254.169.254/latest/meta-data/; done" },
        { write: "inside.txt", text: "made in a container\n" },
        { commit: "From a container" },
        { write: "left.txt", text: "left\n" },
      ])
    ).id;
    const job = await completed(factory, said);
    expect(factory.file(job.change.branch, "inside.txt")).toBe("made in a container");
    expect(factory.file(job.change.branch, "left.txt")).toBe("left");
    const events = await factory.events(said);
    const refused = events.filter((e) => e.type === "error").map((e) => String(e.data.message));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("169.254.169.254");
    const talk = events
      .filter((e) => e.type === "message")
      .map((e) => String(e.data.text))
      .join("\n");
    expect(talk).toContain("10001");
    expect(talk).toMatch(/CapEff:\s+0{16}/);
    expect(talk).toMatch(/NoNewPrivs:\s+1/);
    expect(talk).toMatch(/Seccomp:\s+2/);
    expect(talk).toContain(String(1500 * 1024 * 1024));
    expect(talk).toContain("4096");
    expect(talk.match(/Read-only file system|Permission denied/g)?.length).toBeGreaterThanOrEqual(
      3,
    );
    expect(talk.match(/No such file/g)).toHaveLength(2);
    await cleared(node.home);

    // The gate is in the workspace: only the attempt that finds the first one's file passes.
    const { id } = await factory.start([
      { write: "part-1.txt", text: "{attempt}\n", once: true },
      { run: "[ -e tries ] && touch go; echo x >> tries" },
      { hold: "/shift/workspace/go" },
      { write: "part-2.txt", text: "{attempt}\n" },
    ]);
    await checkpointed(factory, id, "tries");
    const held = heldBy(node.home).attemptId;
    process.kill(node.child.pid!, "SIGKILL");
    // Nobody is there to stop it: the container ends because its leash was let go.
    await until(
      "the container to end",
      () => !docker("ps", "--quiet", "--filter", `name=${held}`),
      20_000,
    );

    await node.restart();
    const done = await completed(factory, id);
    expect(done.attempts).toHaveLength(2);
    const [one, two] = ["part-1.txt", "part-2.txt"].map((f) => factory.file(done.change.branch, f));
    expect(one).toBe(held);
    expect(two).not.toBe(held);
    await cleared(node.home);
  });
});
