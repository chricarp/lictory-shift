import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Mirror, Mirrors } from "./git.ts";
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
  await expect(mirror.push(host, base, "refs/heads/shift/pay-1", null, signal)).rejects.toThrow(
    "changed",
  );
  await expect(mirror.push(host, base, "refs/heads/shift/pay-1", base, signal)).rejects.toThrow(
    "changed",
  );
  expect(repo.has("refs/heads/shift/pay-1")).toBe(theirs);
  git(repo.bare, "update-ref", "-d", "refs/heads/shift/pay-1");
  await expect(mirror.push(host, base, "refs/heads/shift/pay-1", theirs, signal)).rejects.toThrow(
    "changed",
  );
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
  execFileSync("sh", ["-c", 'rm -rf "$1/objects"/* && echo broken > "$1/HEAD"', "sh", copy]);
  expect(await fetch("one")).toBe(copy);

  await fetch("two");
  await mirrors.use("one", () => mirrors.evict(async () => false));
  expect(execFileSync("ls", [dir], { encoding: "utf8" }).trim()).toBe(copy.split("/").at(-1));
});
