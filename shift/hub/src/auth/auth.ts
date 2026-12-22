import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Config } from "../config.ts";
import type { Database } from "../db/client.ts";
import * as schema from "../db/auth-schema.ts";

export function createAuth(
  config: Pick<Config, "SHIFT_URL" | "SHIFT_SECRET" | "SHIFT_SIGNUP">,
  db: Database,
) {
  return betterAuth({
    appName: "Lictory Shift",
    baseURL: config.SHIFT_URL,
    basePath: "/api/auth",
    secret: config.SHIFT_SECRET,
    database: drizzleAdapter(db, { provider: "pg", schema }),
    telemetry: { enabled: false },
    advanced: { useSecureCookies: new URL(config.SHIFT_URL).protocol === "https:" },
    account: { accountLinking: { enabled: false } },
    emailAndPassword: { enabled: true, disableSignUp: !config.SHIFT_SIGNUP, minPasswordLength: 12 },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
      // Set only by our OIDC callback. A provider can never issue a session for another tenant.
      additionalFields: { activeOrganizationId: { type: "string", required: false, input: false } },
    },
  });
}
export type Auth = ReturnType<typeof createAuth>;
