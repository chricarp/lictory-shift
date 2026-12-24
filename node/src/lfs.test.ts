import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { expect, onTestFinished, test } from "vitest";
import { Mirror } from "./git.ts";
import { fetchObjects, LfsHost, NoLfs, objectPath, pack, sendObjects } from "./lfs.ts";
import { OBJECTS, readPointer } from "./pointer.ts";
import { folder, git, repository, serve } from "./test/host.ts";
import { largeFiles, pointerTo } from "./test/lfs.ts";
import { run } from "./proc.ts";

const signal = new AbortController().signal;
const credential = { username: "shift", password: randomBytes(12).toString("hex") };
async function open() {
  const store = await largeFiles();
  const served = await serve(folder(), credential, undefined, store.answer);
  const host = new LfsHost(served.url, async () => credential, signal);
  return { store, host, url: served.url };
}

test("objects arrive whole, once, and never with our credential at the storage", async () => {
  const { store, host } = await open();
  const wanted = [
    randomBytes(300_000),
    "",
    ...Array.from({ length: 130 }, (_, i) => `file ${i}`),
  ].map((content) => store.add(content));
  const dir = folder();
  expect(await fetchObjects(host, wanted, dir)).toMatchObject({ problem: null });
  for (const { oid } of wanted)
    expect(pointerTo(readFileSync(join(dir, OBJECTS, objectPath(oid)))).oid).toBe(oid);
  expect(store.asked).toEqual(["download", "download"]);
  for (const { headers } of store.seen) expect(headers.authorization).toBeUndefined();
  // They are here for the next attempt.
  expect((await fetchObjects(host, wanted, dir)).there).toHaveLength(132);
  expect(store.asked).toHaveLength(2);

  const out = folder();
  await run(["tar", "-xf", "-", "-C", out], {
    stdin: await buffer(pack(join(dir, OBJECTS), wanted.slice(0, 3), signal)),
    env: { PATH: process.env.PATH! },
  });
  expect(
    readdirSync(out, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()),
  ).toHaveLength(3);
});

test("content that is not what its pointer says stays out, in both directions", async () => {
  const { store, host } = await open();
  const good = store.add("the content");
  store.files.set(good.oid, Buffer.from("the kontent"));
  const other = store.add("other");
  const dir = folder();
  const found = await fetchObjects(host, [good, other], dir);
  expect(found).toMatchObject({ there: [{ oid: other.oid }], problem: expect.any(String) });
  expect(existsSync(join(dir, OBJECTS, objectPath(good.oid)))).toBe(false);

  const mine = pointerTo(randomBytes(200_000));
  for (const content of [randomBytes(200_000), randomBytes(200_001), randomBytes(10)])
    await expect(
      sendObjects(host, [mine], async () =>
        Readable.from([content.subarray(0, 5), content.subarray(5)]),
      ),
    ).rejects.toThrow();
  expect(store.files.has(mine.oid)).toBe(false);
});

test("a host cannot send this machine to its own cloud's metadata", async () => {
  const object = pointerTo("large");
  const moved = createServer((_, res) =>
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end(),
  ).listen(0, "127.0.0.1");
  await once(moved, "listening");
  onTestFinished(() => void moved.close());
  const here = `http://127.0.0.1:${(moved.address() as AddressInfo).port}`;
  const dir = folder();
  for (const [host, href] of [
    [here, "http://169.254.169.254/latest/meta-data"],
    [here, `${here}/file`],
    // What listens on this machine is nobody's storage, unless the repository is here as well.
    ["https://1.1.1.1/acme/demo.git", `${here}/file`],
  ])
    await expect(
      new LfsHost(host!, async () => null, AbortSignal.timeout(5000)).download(
        object,
        { href: href!, header: {} },
        join(dir, "to"),
        join(dir, "part"),
      ),
    ).rejects.toThrow("never goes");
});

test("only what the host lacks is sent, and what is nowhere is named", async () => {
  const { store, host } = await open();
  const known = store.add("known");
  const content = randomBytes(3_000_000);
  const [fresh, lost] = [pointerTo(content), pointerTo("lost")];
  const { missing } = await sendObjects(host, [known, fresh, lost], async ({ oid }) =>
    oid === fresh.oid ? Readable.from([content]) : null,
  );
  expect(missing).toMatchObject([{ oid: lost.oid }]);
  expect(store.files.get(fresh.oid)?.equals(content)).toBe(true);
  expect(store.verified).toEqual([fresh.oid]);
  expect(store.seen.filter((s) => s.method === "PUT")).toHaveLength(1);
});

test("what the host does not have, and a host without large files, is a reason and no crash", async () => {
  const { store, host } = await open();
  const here = store.add("here");
  const found = await fetchObjects(host, [here, pointerTo("elsewhere")], folder());
  expect(found.there).toMatchObject([{ oid: here.oid }]);
  expect(found.problem).toBeTruthy();
  const plain = await serve(folder(), credential);
  const none = new LfsHost(plain.url, async () => credential, signal);
  await expect(none.ask("download", [here])).rejects.toBeInstanceOf(NoLfs);
});

test("pointers are found in a commit and in new history, and nothing that only looks like one", async () => {
  const repo = repository();
  const [one, two, three] = [pointerTo("one"), pointerTo("two"), pointerTo("three")];
  writeFileSync(join(repo.seed, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
  // No filter here, so git keeps the text as it is.
  git(repo.seed, "config", "filter.lfs.required", "false");
  const base = repo.commit("main", "one.bin", one.text);
  repo.commit("work", "two.bin", two.text, base);
  repo.commit("work", "two.bin", three.text, "work");
  const head = repo.commit(
    "work",
    "notes.md",
    `About pointers:\n${pointerTo("four").text}`,
    "work",
  );
  const mirror = new Mirror(join(folder(), "copy.git"));
  await mirror.fetch(
    { url: repo.url, credential: null },
    [{ from: "refs/heads/work", to: "refs/x/work" }],
    head,
    signal,
  );
  const oids = async (known?: string[]) =>
    (await mirror.pointers(head, known)).map((p) => p.oid).toSorted();
  expect(await oids()).toEqual([one.oid, three.oid].toSorted());
  // Two is gone from the files but in the history that gets pushed.
  expect(await oids([base])).toEqual([two.oid, three.oid].toSorted());
  expect(await oids([head])).toEqual([]);
  expect(readPointer(`${one.text}more`)).toBeNull();
});

test("a file with a pointer's text is only that where nothing says Git LFS", async () => {
  const repo = repository();
  const base = repo.has("refs/heads/main");
  git(repo.seed, "config", "filter.lfs.required", "false");
  const example = repo.commit("main", "pointer.example", pointerTo("one").text);
  repo.commit("main", ".gitattributes", "*.bin filter=lfs\n");
  const added = repo.commit("main", "two.bin", pointerTo("two").text);
  // Whoever has these commits still needs the file, though nothing says so any more.
  const removed = repo.commit("main", ".gitattributes", "");
  const mirror = new Mirror(join(folder(), "copy.git"));
  const from = "refs/heads/main";
  await mirror.fetch({ url: repo.url, credential: null }, [{ from, to: "refs/x/a" }], base, signal);
  expect(await mirror.pointers(example, [base])).toEqual([]);
  expect(await mirror.pointers(removed, [added])).toEqual([]);
  const oids = (await mirror.pointers(removed, [example])).map((p) => p.oid);
  expect(oids).toEqual([pointerTo("two").oid]);
});
