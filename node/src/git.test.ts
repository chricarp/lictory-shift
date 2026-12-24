import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { HostError, Mirror, Mirrors } from "./git.ts";
import { folder, git, repository, serve } from "./test/host.ts";

const signal = new AbortController().signal;
const credential = { username: "x-token", password: randomBytes(16).toString("hex") };
const main = [{ from: "refs/heads/main", to: "refs/shift/a/base" }];

test("a credential reaches the host and no argument list or file", async () => {
  const repo = repository();
  git(repo.bare, "config", "http.receivepack", "true");
  const host = await serve(repo.dir, credential);
  const lists: string[] = [];
  host.onRequest(() =>
    lists.push(execFileSync("ps", ["-ww", "-eo", "args"], { encoding: "utf8" })),
  );
  const mirror = new Mirror(join(folder(), "copy.git"));
  const { defaultBranch, refs } = await mirror.look(host, ["refs/heads/main"], signal);
  expect(defaultBranch).toBe("main");
  const sha = refs.get("refs/heads/main")!;
  await mirror.fetch(host, main, sha, signal);
  await mirror.push(host, sha, "refs/heads/shift/pay-1", null, signal);
  expect(repo.has("refs/heads/shift/pay-1")).toBe(sha);

  expect(lists.some((l) => l.includes(host.url))).toBe(true);
  const encoded = Buffer.from(`${credential.username}:${credential.password}`).toString("base64");
  for (const secret of [credential.password, encoded]) {
    // Only the line in question: the list shows what else runs on the machine.
    expect(
      lists
        .join("\n")
        .split("\n")
        .filter((line) => line.includes(secret)),
    ).toEqual([]);
    expect(() => execFileSync("grep", ["-r", "--quiet", secret, mirror.dir])).toThrow();
  }
  await expect(
    mirror.look({ ...host, credential: { ...credential, password: "wrong-password" } }, [], signal),
  ).rejects.toThrow();
});

test("a push only moves a branch that is where it was", async () => {
  const repo = repository();
  const host = { url: repo.url, credential: null };
  const mirror = new Mirror(join(folder(), "copy.git"));
  const base = repo.has("refs/heads/main");
  await mirror.fetch(host, main, base, signal);
  const theirs = repo.commit("shift/pay-1", "theirs.txt", "1");
  // They made the branch, moved it, and removed it: each time ours is refused.
  expect(await mirror.push(host, base, "refs/heads/shift/pay-1", null, signal)).toBe(false);
  expect(await mirror.push(host, base, "refs/heads/shift/pay-1", base, signal)).toBe(false);
  expect(repo.has("refs/heads/shift/pay-1")).toBe(theirs);
  git(repo.bare, "update-ref", "-d", "refs/heads/shift/pay-1");
  expect(await mirror.push(host, base, "refs/heads/shift/pay-1", theirs, signal)).toBe(false);
  expect(repo.has("refs/heads/shift/pay-1")).toBe("");
});

test("a push whose answer got lost counts, one the host refused does not", async () => {
  const repo = repository();
  git(repo.bare, "config", "http.receivepack", "true");
  let lose = true;
  const host = await serve(
    repo.dir,
    credential,
    (req) => lose && req.method === "POST" && req.url!.endsWith("/git-receive-pack"),
  );
  const mirror = new Mirror(join(folder(), "copy.git"));
  const base = repo.has("refs/heads/main");
  await mirror.fetch(host, main, base, signal);
  await mirror.push(host, base, "refs/heads/shift/pay-1", null, signal);
  expect(repo.has("refs/heads/shift/pay-1")).toBe(base);
  lose = false;
  git(repo.bare, "config", "http.receivepack", "false");
  await expect(mirror.push(host, base, "refs/heads/shift/pay-2", null, signal)).rejects.toThrow();
});

test("a host that takes a request and never answers is the host's failure, and soon", async () => {
  const repo = repository();
  let silent = false;
  let pushes = 0;
  const host = await serve(repo.dir, credential, undefined, (req) => {
    if (req.url!.includes("receive-pack")) pushes++;
    return silent;
  });
  const mirror = new Mirror(join(folder(), "copy.git"), { silenceSeconds: 1 });
  const base = repo.has("refs/heads/main");
  await mirror.fetch(host, main, base, signal);
  silent = true;
  const failed = { constructor: HostError, silent: true, refused: false };
  await expect(mirror.look(host, [], signal)).rejects.toMatchObject(failed);
  expect(mirror.silent).toBe(true);
  await expect(mirror.fetch(host, main, base, signal)).rejects.toMatchObject(failed);
  // Whether a push arrived is not asked of a host that says nothing.
  const push = () => mirror.push(host, base, "refs/heads/shift/pay-1", null, signal);
  await expect(push()).rejects.toMatchObject(failed);
  expect(pushes).toBe(1);
  silent = false;
  await mirror.look(host, [], signal);
  expect(mirror.silent).toBe(false);
}, 15_000);

test("a host that works on a transfer without a word gets time for it, unless something else can take it", async () => {
  const repo = repository();
  git(repo.bare, "config", "http.receivepack", "true");
  // Curl looks at the last seconds, so on a busy machine it takes up to 7 s more to find a host silent.
  writeFileSync(join(repo.bare, "hooks/pre-receive"), "#!/bin/sh\nsleep 12\n", { mode: 0o755 });
  const host = await serve(repo.dir, credential);
  const mirror = new Mirror(join(folder(), "copy.git"), { silenceSeconds: 3 });
  const base = repo.has("refs/heads/main");
  await mirror.fetch(host, main, base, signal);
  const push = (name: string, hasty: boolean) =>
    mirror.push(host, base, `refs/heads/${name}`, null, signal, hasty);
  const [last, checkpoint] = await Promise.allSettled([push("last", false), push("early", true)]);
  expect(last).toMatchObject({ status: "fulfilled", value: true });
  expect(checkpoint).toMatchObject({ status: "rejected", reason: { silent: true } });
}, 40_000);

test("a damaged copy is made again, and copies nobody uses give way", async () => {
  const repo = repository();
  const host = { url: repo.url, credential: null };
  const dir = folder();
  const mirrors = new Mirrors(dir);
  const base = repo.has("refs/heads/main");
  const fetch = (key: string) =>
    mirrors.use(key, async (mirror) => {
      await mirror.fetch(host, main, base, signal);
      expect(await mirror.resolve("refs/shift/a/base")).toBe(base);
      return mirror.dir;
    });
  const copy = await fetch("one");
  for (const damage of [
    'rm -rf "$1/objects"/*; echo broken > "$1/HEAD"',
    'echo broken > "$1/packed-refs"',
    'rm "$1/HEAD"',
  ]) {
    execFileSync("sh", ["-c", damage, "sh", copy]);
    expect(await fetch("one")).toBe(copy);
  }

  await mirrors.use("one", async (busy) => {
    const other = repo.commit("other", "extra", "x");
    await busy.fetch(
      host,
      [{ from: "refs/heads/other", to: "refs/shift/other/base" }],
      other,
      signal,
    );
    execFileSync("sh", ["-c", 'rm -rf "$1/objects"/*', "sh", busy.dir]);
    const fresh = await fetch("one");
    expect(git(fresh, "rev-parse", "refs/shift/a/base")).toBe(base);
  });
  await fetch("two");
  await mirrors.use("one", () => mirrors.evict(async () => false));
  expect(execFileSync("ls", [dir], { encoding: "utf8" }).trim()).toBe(copy.split("/").at(-1));
});

test("files made to look like pointers cost no time and hide none", async () => {
  const repo = repository();
  const mirror = new Mirror(repo.bare);
  // Each line begins what could be a pointer, and none ever ends.
  const trap = "1\nversion https:\n".repeat(60);
  const real = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12\n`;
  git(repo.seed, "checkout", "--quiet", "-B", "odd", "main");
  for (let i = 0; i < 1500; i++) writeFileSync(join(repo.seed, `f${i}`), `${i}\n${trap}`);
  writeFileSync(join(repo.seed, "bytes"), Buffer.from([0xff, 0xfe, 0, 0xc3, 10]));
  writeFileSync(join(repo.seed, "z-real"), real);
  writeFileSync(join(repo.seed, ".gitattributes"), "z-real filter=lfs\n");
  git(repo.seed, "add", "--all");
  git(repo.seed, "commit", "--quiet", "--message", "Odd");
  git(repo.seed, "push", "--quiet", "origin", "odd");
  const started = performance.now();
  const found = await mirror.pointers(repo.has("refs/heads/odd"), [repo.has("refs/heads/main")]);
  expect(found).toEqual([{ oid: "a".repeat(64), size: 12 }]);
  expect(performance.now() - started).toBeLessThan(3000);
});

test("two jobs that start on a new copy at once both get it", async () => {
  const repo = repository();
  for (let i = 0; i < 300; i++) git(repo.bare, "tag", `v${i}`, "main");
  const host = { url: repo.url, credential: null };
  const base = repo.has("refs/heads/main");
  const mirrors = new Mirrors(folder());
  await Promise.all(
    ["a", "b", "c", "d"].map((name) =>
      mirrors.use("one", async (mirror) => {
        const to = `refs/shift/${name}/base`;
        await mirror.fetch(host, [{ from: "refs/heads/main", to }], base, signal);
        expect(await mirror.resolve(to)).toBe(base);
      }),
    ),
  );
});

test("a sandbox cannot send more than the limit, and nothing half written stays", async () => {
  const repo = repository();
  const agent = repository();
  writeFileSync(join(agent.seed, "big"), randomBytes(3_000_000));
  git(agent.seed, "add", "--all");
  git(agent.seed, "commit", "--quiet", "--message", "Big");
  const host = { url: repo.url, credential: null };
  const mirrors = new Mirrors(folder());
  const command = ["git", "upload-pack", "--strict", join(agent.seed, ".git")];
  const dir = await mirrors.use("one", async ({ dir }) => {
    const mirror = new Mirror(dir, { maxTake: 1_000_000 });
    await mirror.fetch(host, main, repo.has("refs/heads/main"), signal);
    await expect(mirror.take(command, "HEAD", "refs/shift/a/head", signal)).rejects.toThrow();
    return dir;
  });
  expect(readdirSync(join(dir, "objects/pack")).filter((n) => n.startsWith("tmp_"))).toEqual([]);
  const mirror = new Mirror(dir);
  await mirror.take(command, "HEAD", "refs/shift/a/head", signal);
  expect(git(dir, "for-each-ref", "refs/shift")).not.toBe("");
  // As after a kill.
  await mirrors.sweep();
  expect(git(dir, "for-each-ref", "refs/shift")).toBe("");
});
