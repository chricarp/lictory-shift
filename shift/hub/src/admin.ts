// Commands for whoever runs the hub's machine: `docker compose exec hub node hub/src/admin.ts <command>`.
import { verifyAudit } from "./auth/audit.ts";
import { readConfig } from "./config.ts";
import { connect } from "./db/client.ts";
import { ShiftError } from "./domain/core.ts";
import { recoverOwner } from "./domain/organizations.ts";
import { rotateSecrets } from "./domain/secrets.ts";
import { openBus } from "./live/bus.ts";

const usage = `recover [email]   Print a link that gives an owner a new password and removes their second factor.
verify-audit      Recompute the audit log's chain. Ends with 1 if an entry was changed or removed.
rotate-key        Encrypt again what is stored, with SHIFT_ENCRYPTION_KEY. Ends with 1 while the old key is needed.`;

const [command, email] = process.argv.slice(2);
if (!command || !["recover", "verify-audit", "rotate-key"].includes(command)) {
  console.error(usage);
  process.exit(64);
}
const config = readConfig();
const { db, sql, close } = connect(config.SHIFT_DATABASE_URL, 2);
try {
  if (command === "recover") {
    const bus = await openBus(sql);
    const { email: owner, link } = await recoverOwner({ db, config, bus }, email);
    await bus.close();
    console.log(`For ${owner}, once, within 30 minutes:\n${link}`);
  } else if (command === "verify-audit") {
    for (const { organizationId, entries, head, broken } of await verifyAudit(db)) {
      if (broken !== null) process.exitCode = 1;
      console.log(
        broken === null
          ? `${organizationId}: ${entries} entries, all in place. Newest hash: ${head}`
          : `${organizationId}: ${broken ? `entry ${broken} was changed, or one before it removed` : "entries were added around the chain"}.`,
      );
    }
  } else {
    if (!config.SHIFT_ENCRYPTION_KEY_OLD)
      console.error("SHIFT_ENCRYPTION_KEY_OLD is not set, so nothing older can be opened.");
    const { rotated, left, lost } = await rotateSecrets(db, config);
    console.log(`Encrypted with the new key: ${rotated} credentials, files and conversations.`);
    if (lost)
      console.error(
        `${lost} more were encrypted with yet another key. Set that one as SHIFT_ENCRYPTION_KEY_OLD and run this again, or enter those credentials anew.`,
      );
    if (left)
      console.error(
        `Keep SHIFT_ENCRYPTION_KEY_OLD: ${left} still need it. A hub that runs with the old key wrote them. Restart every hub, then run this again.`,
      );
    if (left || lost) process.exitCode = 1;
    else
      console.log(
        "Nothing needs the old key. Remove SHIFT_ENCRYPTION_KEY_OLD and restart every hub.",
      );
  }
} catch (error) {
  console.error(
    error instanceof ShiftError || command === "rotate-key" ? (error as Error).message : error,
  );
  process.exitCode = 1;
} finally {
  await close();
}
