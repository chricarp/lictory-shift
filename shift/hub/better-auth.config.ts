// Read only by the Better Auth schema generator.
import { createAuth } from "./src/auth/auth.ts";
import { connect } from "./src/db/client.ts";

export const auth = createAuth(
  { SHIFT_URL: "http://localhost:4800", SHIFT_SECRET: "x".repeat(32), SHIFT_SIGNUP: false },
  connect("postgres://unused").db,
);
