import {
  apiTokenInput,
  auditFilter,
  auditWebhookInput,
  inviteInput,
  oidcInput,
  organizationRole,
  organizationSettings,
} from "@lictory/shift-contracts";
import { z } from "zod";
import {
  auditActions,
  configureWebhook,
  exportAudit,
  listAudit,
  readWebhook,
  retryWebhook,
} from "../auth/audit.ts";
import { beginTest, configureSso, readSso, records, setScim, testSso } from "../auth/oidc.ts";
import { rememberFlow } from "../auth/public.ts";
import { createToken, listTokens, revokeToken } from "../auth/tokens.ts";
import {
  cancelInvitation,
  changeMember,
  clearSecondFactor,
  invitations,
  invite,
  me,
  members,
  requestReset,
} from "../domain/organizations.ts";
import { erasePerson, formerMembers } from "../domain/retention.ts";
import { readSettings, updateSettings } from "../domain/settings.ts";
import { body, done, query, router } from "./kit.ts";

export const organization = router()
  .get("/me", async (c) => c.json(await me(c.var.hub, c.var.principal)))
  .get("/members", async (c) => c.json({ members: await members(c.var.hub, c.var.principal) }))
  .put("/members/:userId", body(z.object({ role: organizationRole })), async (c) => {
    await changeMember(c.var.hub, c.var.principal, c.req.param("userId"), c.req.valid("json").role);
    return c.json(done);
  })
  .delete("/members/:userId", async (c) => {
    await changeMember(c.var.hub, c.var.principal, c.req.param("userId"), null);
    return c.json(done);
  })
  .post("/members/:userId/reset", async (c) =>
    c.json(await requestReset(c.var.hub, c.var.principal, c.req.param("userId")), 201),
  )
  .delete("/members/:userId/second-factor", async (c) => {
    await clearSecondFactor(c.var.hub, c.var.principal, c.req.param("userId"));
    return c.json(done);
  })
  .get("/former-members", async (c) =>
    c.json({ members: await formerMembers(c.var.hub, c.var.principal) }),
  )
  .delete("/former-members/:userId", async (c) => {
    await erasePerson(c.var.hub, c.var.principal, c.req.param("userId"));
    return c.json(done);
  })
  .get("/organization/settings", async (c) =>
    c.json(await readSettings(c.var.hub, c.var.principal)),
  )
  .patch("/organization/settings", body(organizationSettings.partial()), async (c) => {
    await updateSettings(c.var.hub, c.var.principal, c.req.valid("json"));
    return c.json(done);
  })
  .get("/invitations", async (c) =>
    c.json({ invitations: await invitations(c.var.hub, c.var.principal) }),
  )
  .post("/invitations", body(inviteInput), async (c) =>
    c.json(await invite(c.var.hub, c.var.principal, c.req.valid("json")), 201),
  )
  .delete("/invitations/:id", async (c) => {
    await cancelInvitation(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .get("/tokens", async (c) => c.json({ tokens: await listTokens(c.var.hub, c.var.principal) }))
  .post("/tokens", body(apiTokenInput), async (c) =>
    c.json(await createToken(c.var.hub, c.var.principal, c.req.valid("json")), 201),
  )
  .delete("/tokens/:id", async (c) => {
    await revokeToken(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .get("/audit", query(auditFilter), async (c) =>
    c.json(await listAudit(c.var.hub, c.var.principal, c.req.valid("query"))),
  )
  .get("/audit/actions", async (c) =>
    c.json({ actions: await auditActions(c.var.hub, c.var.principal) }),
  )
  .get("/audit/export", query(auditFilter), async (c) =>
    c.body(await exportAudit(c.var.hub, c.var.principal, c.req.valid("query")), 200, {
      "Content-Type": "application/x-ndjson",
      "Content-Disposition": 'attachment; filename="audit.ndjson"',
    }),
  )
  .get("/audit/webhook", async (c) =>
    c.json({ webhook: await readWebhook(c.var.hub, c.var.principal) }),
  )
  .put("/audit/webhook", body(auditWebhookInput), async (c) => {
    await configureWebhook(c.var.hub, c.var.principal, c.req.valid("json"));
    return c.json(done);
  })
  .delete("/audit/webhook", async (c) => {
    await configureWebhook(c.var.hub, c.var.principal, null);
    return c.json(done);
  })
  .post("/audit/webhook/retry", async (c) => {
    await retryWebhook(c.var.hub, c.var.principal);
    return c.json(done);
  })
  .get("/sso", async (c) => c.json(await readSso(c.var.hub, c.var.principal)))
  .post(
    "/sso/records",
    body(oidcInput.pick({ issuer: true, clientId: true, domains: true })),
    (c) => c.json({ records: records(c.var.hub, c.var.principal, c.req.valid("json")) }),
  )
  .post("/sso/check", body(oidcInput), async (c) =>
    c.json(await testSso(c.var.hub, c.var.principal, c.req.valid("json"))),
  )
  .put("/sso", body(oidcInput), async (c) => {
    await configureSso(c.var.hub, c.var.principal, c.req.valid("json"));
    return c.json(done);
  })
  .post("/sso/test", async (c) => {
    const { url, cookie } = await beginTest(c.var.hub, c.var.principal);
    rememberFlow(c, cookie);
    return c.json({ url });
  })
  .post("/sso/scim", async (c) =>
    c.json({ token: await setScim(c.var.hub, c.var.principal, true) }, 201),
  )
  .delete("/sso/scim", async (c) => {
    await setScim(c.var.hub, c.var.principal, false);
    return c.json(done);
  })
  .delete("/sso", async (c) => {
    await configureSso(c.var.hub, c.var.principal, null);
    return c.json(done);
  });
