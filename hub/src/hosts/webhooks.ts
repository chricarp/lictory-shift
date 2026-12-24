import { createHmac } from "node:crypto";
import { webhookDelivery } from "../db/schema.ts";
import { hash, sameHash, ShiftError, write, type Hub } from "../domain/core.ts";
import { readSecret } from "../domain/secrets.ts";
import { hostRow } from "./credentials.ts";

export async function webhook(hub: Hub, org: string, id: string, request: Request) {
  const row = await hostRow(hub.db, org, id);
  const denied = () => new ShiftError("unauthenticated", "Check the webhook secret and signature.");
  if (!row.webhookSecretId) throw denied();
  const secret = await readSecret(hub.db, hub.config, org, "hook:" + id, row.webhookSecretId);
  const header = (name: string) => request.headers.get(name) ?? "";
  const bytes = Buffer.from(await request.arrayBuffer());
  let deliveryId: string;
  if (row.kind === "github") {
    const signature = "sha256=" + createHmac("sha256", secret).update(bytes).digest("hex");
    if (!sameHash(hash(signature), hash(header("x-hub-signature-256")))) throw denied();
    deliveryId = header("x-github-delivery");
  } else {
    deliveryId = header("webhook-id");
    const time = header("webhook-timestamp");
    if (!/^\d+$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300) throw denied();
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    if (key.length < 16) throw denied();
    const signature =
      "v1," +
      createHmac("sha256", key)
        .update(deliveryId + "." + time + ".")
        .update(bytes)
        .digest("base64");
    if (
      !header("webhook-signature")
        .split(" ")
        .some((s) => sameHash(hash(signature), hash(s)))
    )
      throw denied();
  }
  if (!deliveryId || deliveryId.length > 200) throw denied();
  // Signed payloads narrow a refresh. Only the subsequent API reads supply evidence.
  let hint: Record<string, unknown> = {};
  try {
    const data = JSON.parse(bytes.toString());
    const repo = data.repository?.full_name ?? data.project?.path_with_namespace;
    const number =
      data.pull_request?.number ??
      data.merge_request?.iid ??
      (data.issue?.pull_request && data.issue.number) ??
      (data.object_kind === "merge_request" ? data.object_attributes?.iid : null);
    const head =
      data.check_run?.head_sha ?? data.check_suite?.head_sha ?? data.sha ?? data.commit?.id;
    const branch =
      typeof data.ref === "string" && data.ref.startsWith("refs/heads/")
        ? data.ref.slice(11)
        : null;
    hint = {
      ...(typeof repo === "string" && { repo }),
      ...((data.pull_request ? data.action === "labeled" : data.changes?.labels) && {
        labeled: true,
      }),
      ...(Number.isSafeInteger(number)
        ? { number }
        : typeof head === "string"
          ? { head }
          : branch
            ? { branch }
            : {}),
      ...((data.issue && !data.issue.pull_request) || data.object_kind === "issue"
        ? { issues: true }
        : {}),
    };
  } catch {
    /* Ping or unfamiliar event. */
  }
  await write(hub, org, async (w) => {
    const current = await hostRow(w.tx, org, id);
    if (current.webhookSecretId !== row.webhookSecretId) throw denied();
    const inserted = await w.tx
      .insert(webhookDelivery)
      .values({ organizationId: org, connectionId: id, deliveryId })
      .onConflictDoNothing()
      .returning();
    if (inserted.length)
      await w.enqueue("host.poll", "hook:" + id + ":" + deliveryId, { connectionId: id, ...hint });
  });
}
