import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codingToolIds } from "@lictory/shift-contracts/profiles";
import type { RunResult } from "../proc.ts";

/** Where Shift's image has the engine and a Node for it, all in one folder. */
export const TOOLS = "/opt/shift";
/** Where jobs find each coding agent the machine installed. Shift's image has these folders, empty and theirs. */
export const AGENTS = "/opt/agents";
const agentPath = codingToolIds.map((id) => `${AGENTS}/${id}/bin`).join(":");

/** The user jobs run as, for programs that ask the system instead of the environment. */
const USER = "shift:x:10001:10001::/shift/home:/bin/sh";
const GROUP = "shift:x:10001:";
/**
 * Nothing in here runs a program of the image: that happens only in a confined job. Folders its tools
 * write to go to the home folder, since the rest is read-only.
 */
const recipe = (image: string) => `FROM ${image}
COPY passwd group /etc/
COPY --chown=10001:10001 --chmod=0700 home /shift
ENV PATH="${agentPath}:\${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}:${TOOLS}/bin" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 GOPATH=/shift/home/go CARGO_HOME=/shift/home/.cargo MAVEN_CONFIG=
USER 10001:10001
WORKDIR /shift
ENTRYPOINT []
`;

type Runtime = {
  call(args: string[]): Promise<string>;
  /** Like `call`, for what may take long or fail. */
  run(args: string[], minutes: number): Promise<RunResult>;
  label: string;
};

/** Gets a newer version of an image when there is one. Without a way to its registry the local one has to do. */
export async function refresh({ run }: Runtime, image: string): Promise<void> {
  const pulled = await run(["pull", "--quiet", image], 30);
  if (pulled.code === 0) return;
  const here = await run(["image", "inspect", "--format={{.Id}}", image], 1);
  if (here.code !== 0)
    throw new Error(
      `The machine cannot get it: ${pulled.stderr.trim().split("\n").at(-1)!.slice(0, 300)}`,
    );
}

/** Makes an image of a project's own fit for a job. Returns its name on this machine. */
export async function adapt(runtime: Runtime, image: string): Promise<string> {
  const { call, run, label } = runtime;
  await refresh(runtime, image);
  const made = createHash("sha256")
    .update((await call(["image", "inspect", "--format={{.Id}}", image])).trim() + recipe(image))
    .digest("hex")
    .slice(0, 24);
  const name = `lictory-shift-own:${made}`;
  if ((await run(["image", "inspect", "--format={{.Id}}", name], 1)).code === 0) return name;

  const dir = await mkdtemp(join(tmpdir(), "shift-image-"));
  const id = (await call(["create", `--label=${label}`, image, "true"])).trim();
  try {
    for (const [file, line] of [
      ["passwd", USER],
      ["group", GROUP],
    ] as const) {
      const path = join(dir, file);
      const copied = await run(["cp", `${id}:/etc/${file}`, path], 2);
      // A link in the image must not lead to a file of this machine.
      const plain = copied.code === 0 && (await lstat(path)).isFile();
      const before = plain ? await readFile(path, "utf8") : "";
      await rm(path, { recursive: true, force: true });
      const others = before.split("\n").filter((l) => l && l.split(":")[2] !== "10001");
      await writeFile(path, `${[...others, line].join("\n")}\n`);
    }
    await mkdir(join(dir, "home"));
    await writeFile(join(dir, "Dockerfile"), recipe(image));
    const own = `sh.lictory.shift.own=${createHash("sha256").update(image).digest("hex").slice(0, 24)}`;
    const args = ["--quiet", "--network=none", `--label=${label}`, `--label=${own}`];
    const built = await run(["build", ...args, `--tag=${name}`, dir], 30);
    if (built.code !== 0) throw new Error(built.stderr.trim().slice(-600));
    const all = await call([
      "image",
      "ls",
      `--filter=label=${label}`,
      `--filter=label=${own}`,
      "--format={{.Repository}}:{{.Tag}}",
    ]);
    const old = all.split("\n").filter((n) => n.startsWith("lictory-shift-own:") && n !== name);
    // Those that jobs still use stay.
    if (old.length) await run(["image", "rm", ...old], 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await run(["rm", "--force", "--volumes", id], 2);
  }
  return name;
}
