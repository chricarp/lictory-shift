import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");
/** An empty variable means unset. `NAME_FILE` names a file that has the value of `NAME`. */
function settingsOf(env: NodeJS.ProcessEnv) {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  for (const name of Object.keys(configSchema.shape)) {
    const file = set[`${name}_FILE`];
    if (!file) continue;
    if (set[name]) throw new Error(`Set ${name} or ${name}_FILE, not both.`);
    set[name] = readFileSync(file, "utf8").trim();
  }
  return set;
}

export const configSchema = z.object({
  SHIFT_URL: z.url().describe("Public address of the console and API."),
  SHIFT_DATABASE_URL: z.string().min(1).describe("PostgreSQL connection string."),
  SHIFT_SECRET: z.string().min(32).describe("Signs sessions. 32 characters or more."),
  SHIFT_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe("Encrypts stored credentials. 64 hex characters."),
  SHIFT_ENCRYPTION_KEY_OLD: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .describe("The key before this one. Needed until `rotate-key` has encrypted everything again."),
  SHIFT_SMTP_URL: z
    .url({ protocol: /^smtps?$/ })
    .optional()
    .describe("SMTP relay URL, including credentials when needed."),
  SHIFT_SMTP_FROM: z.email().optional().describe("Sender address for notifications."),
  SHIFT_PORT: z.coerce.number().int().default(4800).describe("Port the hub listens on."),
  SHIFT_HOST: z.string().default("127.0.0.1").describe("Address the hub listens on."),
  SHIFT_METRICS_TOKEN: z
    .string()
    .min(24)
    .optional()
    .describe("Bearer token for /metrics. Without it only direct loopback requests are accepted."),
  SHIFT_ROLE: z
    .enum(["all", "api", "worker", "gateway"])
    .default("all")
    .describe("Run everything, the API, background workers, or only the model gateway."),
  SHIFT_WORKSPACE_DOMAIN: z
    .string()
    .optional()
    .describe("Wildcard domain for live workspaces, one origin per job: `<job>.<domain>`."),
  SHIFT_LEASE_SECONDS: z.coerce
    .number()
    .int()
    .min(3)
    .default(90)
    .describe("How long a job stays with a node that went silent."),
  SHIFT_PARK_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .default(300)
    .describe(
      "How long a job that waits for a person keeps its machine. Then it is saved and waits without one.",
    ),
  SHIFT_NODE_BUNDLE: z
    .string()
    .default(fileURLToPath(new URL("../../install", import.meta.url)))
    .describe("Folder with the node that `/install.sh` puts on machines. The hub's image has it."),
  SHIFT_LOCALHOST: z
    .string()
    .optional()
    .describe(
      "Name under which a hub in a container reaches its own machine. Model servers entered as localhost are asked there.",
    ),
  SHIFT_LOCAL_REPOSITORIES: flag.describe(
    "Accepts `file://` repositories, and pushes to those without a code host. For development and tests.",
  ),
  SHIFT_SETUP_TOKEN: z
    .string()
    .min(16)
    .max(512)
    .optional()
    .describe("First owner setup token. If unset, the hub prints a one-time link."),
  SHIFT_SETUP_MACHINE_TOKEN: z
    .string()
    .min(24)
    .optional()
    .describe("Join token for one machine, good for a day after setup. `try.sh` sets it."),
  SHIFT_SETUP_REPOSITORY: z
    .url()
    .optional()
    .describe("Repository of the first project, made at setup. `try.sh` sets it."),
  SHIFT_IDENTITY_PRIVATE_HOSTS: z
    .string()
    .optional()
    .describe(
      "Comma-separated HTTPS hostnames allowed to use private addresses for OIDC and audit delivery.",
    ),
  SHIFT_PROXY_HOPS: z.coerce
    .number()
    .int()
    .min(0)
    .max(10)
    .default(0)
    .describe(
      "Reverse proxies in front of the hub. Above 0, rate limits read the caller from X-Forwarded-For, so the hub must be reachable only through them.",
    ),
});
export type Config = z.infer<typeof configSchema>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(settingsOf(env));
  if (parsed.success) return parsed.data;
  throw new Error(
    `Configuration is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
  );
}
