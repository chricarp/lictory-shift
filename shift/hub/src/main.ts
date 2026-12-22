import { workspaceServer } from "./workspaces/server.ts";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import { readConfig } from "./config.ts";
import { connect } from "./db/client.ts";
import { migrateDatabase } from "./db/migrate.ts";
import { openBus } from "./live/bus.ts";
import { closeGateway } from "./gateway/calls.ts";
import { setupLink } from "./domain/organizations.ts";
import { startWorker } from "./worker/worker.ts";

const config = readConfig();
await migrateDatabase(config.SHIFT_DATABASE_URL);
const connection = connect(config.SHIFT_DATABASE_URL, 20);
const hub = { db: connection.db, config, bus: await openBus(connection.sql) };
if (config.SHIFT_ROLE !== "worker") {
  const link = await setupLink(hub);
  if (link) console.log(`Set up Lictory Shift at ${link}`);
}
const stopWorker = config.SHIFT_ROLE === "api" ? null : startWorker(hub);
const auth = createAuth(config, connection.db);
const app = createApp(hub, auth);
const server =
  config.SHIFT_ROLE === "worker"
    ? null
    : workspaceServer(hub, auth, getRequestListener(app.fetch)).listen(
        config.SHIFT_PORT,
        config.SHIFT_HOST,
        () =>
          console.log(
            JSON.stringify({
              level: "info",
              message: "Lictory Shift is ready",
              url: config.SHIFT_URL,
              port: config.SHIFT_PORT,
              role: config.SHIFT_ROLE,
            }),
          ),
      );

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // Open streams and long polls would hold the server forever; their clients reconnect.
  setTimeout(() => process.exit(0), 10_000).unref();
  await stopWorker?.();
  if (server)
    await new Promise(
      (resolve) => (
        server.close(resolve),
        "closeAllConnections" in server && server.closeAllConnections()
      ),
    );
  // Calls cut off here still have their use recorded.
  await closeGateway(hub);
  await hub.bus.close();
  await connection.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
