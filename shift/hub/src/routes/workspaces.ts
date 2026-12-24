import type { WorkspaceLink } from "@lictory/shift-contracts/workspaces";
import { ShiftError } from "../domain/core.ts";
import { ticket } from "../workspaces/access.ts";
import { router } from "./kit.ts";

export const workspaces = router().post("/jobs/:id/workspace", async (c) => {
  const { hub, auth, principal } = c.var;
  const current = await auth.api.getSession({ headers: c.req.raw.headers });
  if (
    !current ||
    principal.kind !== "person" ||
    principal.token ||
    current.user.id !== principal.userId
  )
    throw new ShiftError("forbidden", "Sign in to open a workspace.");
  return c.json(
    (await ticket(hub, principal, current.session.id, c.req.param("id"))) satisfies WorkspaceLink,
  );
});
