import { z } from "zod";

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");
/** An empty variable means unset: Compose passes `VAR=` for one the operator left out. */
const unset = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));

export const configSchema = z.object({
  SHIFT_URL: z.url().describe("Public address of the console and API."),
  SHIFT_DATABASE_URL: z.string().min(1).describe("PostgreSQL connection string."),
  SHIFT_SECRET: z.string().min(32).describe("Signs sessions. 32 characters or more."),
  SHIFT_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe("Encrypts stored credentials. 64 hex characters."),
  SHIFT_PORT: z.coerce.number().int().default(4800).describe("Port the hub listens on."),
  SHIFT_HOST: z.string().default("127.0.0.1").describe("Address the hub listens on."),
  SHIFT_ROLE: z
    .enum(["all", "api", "worker"])
    .default("all")
    .describe("What this process runs. Run several `api` and `worker` processes for availability."),
  SHIFT_WORKSPACE_DOMAIN: z
    .string()
    .optional()
    .describe("Wildcard domain for live workspaces, one origin per job: `<job>.<domain>`."),
  SHIFT_LOCAL_REPOSITORIES: flag.describe(
    "Accepts `file://` repositories. For development and tests.",
  ),
  SHIFT_SIGNUP: flag.describe(
    "Lets anyone with the address create an account. Off: accounts come from invitations and single sign-on.",
  ),
});
export type Config = z.infer<typeof configSchema>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(unset(env));
  if (parsed.success) return parsed.data;
  throw new Error(
    `Configuration is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
  );
}
