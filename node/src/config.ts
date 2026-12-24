import { cpus, homedir, hostname, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostRule } from "@lictory/shift-contracts/network";
import { isolations } from "@lictory/shift-contracts/node-protocol";
import { z } from "zod";
import { egressModes } from "./egress.ts";
import { release } from "./release.ts";

const list = z
  .string()
  .default("")
  .transform((v) =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
const positive = z.coerce.number().positive();
const built = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** A gigabyte stays for the machine itself. An agent and its builds want about four, and two cores. */
const usable = (memoryMb: number) => memoryMb - 1024;
export const jobsOn = (memoryMb: number, cores: number) =>
  Math.max(1, Math.min(16, cores >> 1, Math.floor(usable(memoryMb) / 4096)));
/** All jobs together never get more than the machine has. */
export const memoryOf = (memoryMb: number, jobs: number) =>
  Math.floor(Math.min(8192, usable(memoryMb) / jobs));

export const configSchema = z.object({
  SHIFT_URL: z.url().describe("Address of the hub."),
  SHIFT_TUNNEL_HUBS: list
    .pipe(z.array(z.url({ protocol: /^https?$/ })))
    .describe("Direct URLs of all API replicas, separated by commas. Defaults to SHIFT_URL."),
  SHIFT_NODE_TOKEN: z
    .string()
    .optional()
    .describe("One-time enrollment token. Needed once; the node keeps its own credential after."),
  SHIFT_NODE_TOKEN_FILE: z
    .string()
    .optional()
    .describe("File with the token instead. The node removes it once it has joined."),
  SHIFT_NODE_NAME: z.string().trim().min(1).max(80).default(hostname().slice(0, 80)),
  SHIFT_NODE_DIR: z
    .string()
    .default(join(homedir(), ".lictory-shift"))
    .transform((v) => resolve(v))
    .describe("Where the node keeps its credential, repository mirrors and workspaces."),
  SHIFT_NODE_SLOTS: z.coerce
    .number()
    .int()
    .min(1)
    .max(128)
    .default(jobsOn(totalmem() / 2 ** 20, cpus().length))
    .describe(
      "Jobs that run at the same time. Default: as many as have 4 GB of memory and two cores each, 16 at most.",
    ),
  SHIFT_NODE_ISOLATION: z
    .enum(isolations)
    .default("container")
    .describe(
      "`container`. `process` is for developing Shift: it holds no agent back, and has no services or images of a project.",
    ),
  SHIFT_NODE_RUNTIME: z.enum(["docker", "podman"]).default("docker"),
  SHIFT_NODE_OCI_RUNTIME: z
    .string()
    .regex(/^[\w.-]+$/)
    .optional()
    .describe("What starts job containers instead of runc, such as `runsc`. Docker must know it."),
  SHIFT_NODE_IMAGE: z
    .string()
    .default(release.image)
    .describe("The engine's image. Default: the one this version was made with."),
  SHIFT_NODE_EGRESS: z
    .enum(egressModes)
    .default("public")
    .describe(
      "What jobs in containers reach. `public`: the internet, no private network. `allowlist`: only SHIFT_NODE_EGRESS_ALLOW. `open`: everything this machine reaches, unfiltered.",
    ),
  SHIFT_NODE_EGRESS_ALLOW: list
    .transform((rules) => rules.map((rule) => rule.toLowerCase()))
    .pipe(z.array(hostRule))
    .describe(
      "Hosts, separated by commas: example.com, *.example.com, example.com:8443, or `registries` for the common package registries. A host on a private network must be here by its whole name. The hub is always reachable. Default with `allowlist`: `registries`.",
    ),
  SHIFT_NODE_MEMORY_MB: positive
    .optional()
    .describe(
      "Memory limit of one job's container. Default: its share of the machine, 8 GB at most.",
    ),
  SHIFT_NODE_CPUS: positive
    .default(4)
    // Docker starts no container that may use more cores than there are.
    .transform((cores) => Math.min(cores, cpus().length))
    .describe("CPU limit of one job's container. The machine's cores at most."),
  SHIFT_NODE_PIDS: positive.default(4096).describe("Process limit of one job's container."),
  SHIFT_ENGINE: z
    .string()
    .default(built(".engine/apps/server/dist/bin.mjs"))
    .describe("The engine's server, for `process` isolation. The container image brings its own."),
  SHIFT_NODE_PASS_ENV: list.describe(
    "Variables every engine gets from this machine, such as a cloud identity. Agents can read them.",
  ),
  SHIFT_NODE_NPMRC: z
    .string()
    .optional()
    .describe(
      "File with npm settings for installing coding agents here, such as another registry and its credential. Wins over the organization's registry. Jobs do not see it.",
    ),
  SHIFT_NODE_MIN_DISK_MB: positive
    .default(5000)
    .describe("Takes no work below this much free disk."),
  SHIFT_NODE_CHECKPOINT_SECONDS: positive.default(180),
  SHIFT_NODE_UPDATES: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true")
    .describe("Takes the hub's version of the node when it changes. Needs the installed service."),
  SHIFT_NODE_UPDATE_WAIT_MINUTES: z.coerce
    .number()
    .nonnegative()
    .default(30)
    .describe("How long an update waits for running jobs. Then it saves them and gives them back."),
  SHIFT_NODE_INSTALL: z
    .string()
    .optional()
    .describe("Set by the installed service: the folder with the node's versions."),
  SHIFT_NODE_SETUP_MINUTES: positive
    .default(30)
    .describe("Time limit of a project's setup command."),
});
export type Config = z.infer<typeof configSchema> & { SHIFT_NODE_MEMORY_MB: number };

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty variable means unset.
  const parsed = configSchema.safeParse(
    Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")),
  );
  if (parsed.success)
    return {
      ...parsed.data,
      SHIFT_NODE_MEMORY_MB:
        parsed.data.SHIFT_NODE_MEMORY_MB ??
        memoryOf(totalmem() / 2 ** 20, parsed.data.SHIFT_NODE_SLOTS),
    };
  throw new Error(
    `Configuration is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
  );
}
