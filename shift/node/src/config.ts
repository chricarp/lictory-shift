import { cpus, homedir, hostname, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isolations } from "@lictory/shift-contracts/node-protocol";
import { z } from "zod";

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
const built = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

export const configSchema = z.object({
  SHIFT_URL: z.url().describe("Address of the hub."),
  SHIFT_TUNNEL_HUBS: list
    .pipe(z.array(z.url({ protocol: /^https?$/ })))
    .describe("Direct URLs of all API replicas, separated by commas. Defaults to SHIFT_URL."),
  SHIFT_NODE_TOKEN: z
    .string()
    .optional()
    .describe("One-time enrollment token. Needed once; the node keeps its own credential after."),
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
    // An agent and its builds want about two cores and four gigabytes.
    .default(Math.max(1, Math.min(16, cpus().length >> 1, Math.floor(totalmem() / 2 ** 32))))
    .describe("Jobs that run at the same time."),
  SHIFT_NODE_ISOLATION: z
    .enum(isolations)
    .default("container")
    .describe("`container`, or `process` for development and machines one team trusts."),
  SHIFT_NODE_RUNTIME: z.enum(["docker", "podman"]).default("docker"),
  SHIFT_NODE_IMAGE: z.string().default("ghcr.io/chricarp/lictory-shift-engine:latest"),
  SHIFT_NODE_NETWORK: z
    .string()
    .optional()
    .describe(
      "Existing container network for all jobs, such as one with a filtering proxy. Default: a network for each job.",
    ),
  SHIFT_NODE_MEMORY_MB: positive.default(8192).describe("Memory limit of one job's container."),
  SHIFT_NODE_CPUS: positive.default(4).describe("CPU limit of one job's container."),
  SHIFT_NODE_PIDS: positive.default(4096).describe("Process limit of one job's container."),
  SHIFT_ENGINE: z
    .string()
    .default(built("apps/server/dist/bin.mjs"))
    .describe("The T3 Code server, for `process` isolation. The container image brings its own."),
  SHIFT_NODE_PASS_ENV: list.describe(
    "Variables every engine gets from this machine, such as a cloud identity. Agents can read them.",
  ),
  SHIFT_NODE_MIN_DISK_MB: positive
    .default(5000)
    .describe("Takes no work below this much free disk."),
  SHIFT_NODE_CHECKPOINT_SECONDS: positive.default(180),
  SHIFT_NODE_SETUP_MINUTES: positive
    .default(30)
    .describe("Time limit of a project's setup command."),
});
export type Config = z.infer<typeof configSchema>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty variable means unset.
  const parsed = configSchema.safeParse(
    Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")),
  );
  if (parsed.success) return parsed.data;
  throw new Error(
    `Configuration is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
  );
}
