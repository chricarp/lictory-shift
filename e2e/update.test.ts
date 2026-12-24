import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { node as nodes } from "@lictory/shift-hub/db/schema";
import { createEnrollment } from "@lictory/shift-hub/domain/fleet";
import { eq } from "drizzle-orm";
import { afterAll, expect, test } from "vitest";
import { checkpointed, completed } from "./drills.ts";
import { openFactory, until } from "./world.ts";

const factory = await openFactory(12);
const running = new Set<ChildProcess>();
let over = false;
afterAll(async () => {
  over = true;
  for (const child of running) child.kill("SIGTERM");
  await until("the nodes to stop", () => !running.size, 30_000);
});

/** Another image name is enough to make another version. */
const bundle = (name: string) => {
  const folder = join(factory.dir, `install-${name}`);
  execFileSync(process.execPath, [
    fileURLToPath(new URL("../deploy/node/bundle.ts", import.meta.url)),
    folder,
    `image-${name}`,
  ]);
  const { version } = JSON.parse(readFileSync(join(folder, "release.json"), "utf8")) as {
    version: string;
  };
  return { folder, version };
};
/** What the installer leaves on a machine, with a loop in the place of systemd. */
async function installed(name: string, from: ReturnType<typeof bundle>) {
  const home = join(factory.dir, name);
  const version = join(home, "versions", from.version);
  mkdirSync(join(version, "runtime"), { recursive: true });
  execFileSync("tar", ["-xzf", join(from.folder, "node.tar.gz"), "-C", version]);
  symlinkSync(process.execPath, join(version, "runtime/node"));
  symlinkSync(`versions/${from.version}`, join(home, "current"));
  const { token } = await createEnrollment(factory.hub, factory.org.owner, factory.org.poolId);
  writeFileSync(join(home, "join-token"), token, { mode: 0o600 });
  const log = { text: "" };
  const start = () => {
    const child = spawn("sh", [join(version, "launch.sh")], {
      env: {
        PATH: `${factory.dir}:${process.env.PATH}`,
        LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ?? "",
        HOME: home,
        SHIFT_URL: factory.url,
        SHIFT_NODE_NAME: name,
        SHIFT_NODE_DIR: join(home, "state"),
        SHIFT_NODE_INSTALL: home,
        SHIFT_NODE_TOKEN_FILE: join(home, "join-token"),
        SHIFT_NODE_SLOTS: "1",
        SHIFT_NODE_ISOLATION: "process",
        SHIFT_ENGINE: fileURLToPath(new URL("../.engine/apps/server/dist/bin.mjs", import.meta.url)),
        SHIFT_NODE_MIN_DISK_MB: "500",
        SHIFT_NODE_CHECKPOINT_SECONDS: "1",
        SHIFT_NODE_UPDATE_WAIT_MINUTES: "0.02",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (text) => (log.text += String(text)));
    child.once("exit", () => {
      running.delete(child);
      if (!over) start();
    });
  };
  start();
  await until(`${name} to join`, () => existsSync(join(home, "ready")), 30_000).catch((error) => {
    throw new Error(`${error}\n${log.text}`);
  });
  return {
    log,
    home,
    current: () => readlinkSync(join(home, "current")).replace("versions/", ""),
  };
}
const machines = async () =>
  (
    await factory.hub.db
      .select()
      .from(nodes)
      .where(eq(nodes.organizationId, factory.org.organizationId))
  ).map((n) => n.machine);

test("nodes follow the hub one by one with their jobs, and take back a version that does not start", async () => {
  const [first, second] = [bundle("one"), bundle("two")];
  await factory.restartHub({ SHIFT_NODE_BUNDLE: first.folder });
  const both = await Promise.all(["a", "b"].map((name) => installed(name, first)));
  expect(existsSync(join(both[0]!.home, "join-token"))).toBe(false);
  const { id } = await factory.start([
    { run: "[ -e tries ] && touch go; echo x >> tries" },
    { hold: "go" },
    { write: "done.txt", text: "done\n" },
  ]);
  await checkpointed(factory, id, "tries");

  await factory.restartHub({ SHIFT_NODE_BUNDLE: second.folder });
  let most = 0;
  await until("both to have the second version", async () => {
    const now = await machines();
    most = Math.max(most, now.filter((m) => m.updating).length);
    return now.every((m) => m.version === second.version);
  });
  expect(most).toBe(1);
  for (const node of both) expect(node.current()).toBe(second.version);
  const job = await completed(factory, id);
  expect(job.attempts.length).toBeGreaterThan(1);
  expect(factory.file(job.change.branch, "done.txt")).toBe("done");

  // It loads, so it passes the first look, and then ends at every start.
  const broken = bundle("broken");
  const work = join(factory.dir, "broken");
  mkdirSync(work);
  execFileSync("tar", ["-xzf", join(broken.folder, "node.tar.gz"), "-C", work]);
  const main = join(work, "node/src/main.ts");
  writeFileSync(
    main,
    readFileSync(main, "utf8").replace(
      "const config =",
      'throw new Error("Broken.");\n  const config =',
    ),
  );
  execFileSync("tar", ["-czf", join(broken.folder, "node.tar.gz"), "-C", work, "."]);
  const release = JSON.parse(readFileSync(join(broken.folder, "release.json"), "utf8")) as object;
  const sha256 = createHash("sha256")
    .update(readFileSync(join(broken.folder, "node.tar.gz")))
    .digest("hex");
  writeFileSync(join(broken.folder, "release.json"), JSON.stringify({ ...release, sha256 }));
  await factory.restartHub({ SHIFT_NODE_BUNDLE: broken.folder });
  await until("one node to go back", async () =>
    (await machines()).some((m) => m.updateFailed === broken.version),
  );
  const said = both.map((n) => n.log.text.split("Broken.").length - 1).toSorted();
  // The other one was never asked.
  expect(said).toEqual([0, 3]);
  for (const node of both) expect(node.current()).toBe(second.version);
  const after = await factory.start([{ write: "after.txt", text: "after\n" }]);
  await completed(factory, after.id);
});
