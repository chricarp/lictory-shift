import { readConfig } from "./config.ts";
import { info, onlyWarn, reason, secrets, warn } from "./log.ts";
import { release } from "./release.ts";
import { signInHere } from "./sign-in-here.ts";
import { Supervisor } from "./supervisor.ts";

// Names are looked up on these threads, and each job may keep a few of them waiting.
process.env.UV_THREADPOOL_SIZE ??= "128";
// Node would print the error as it is, and it may hold a secret.
process.on("uncaughtException", (error) => {
  warn("The node crashed", { error: reason(error), stack: error?.stack });
  process.exit(1);
});
if (process.argv.includes("--version")) {
  // Everything is loaded by now, so this also says that the node starts here.
  console.log(release.version);
  process.exit(0);
}
try {
  const config = readConfig();
  if (process.argv[2] === "sign-in") {
    onlyWarn();
    process.exit(await signInHere(config, process.argv.slice(3).join(" ")));
  }
  secrets.add(config.SHIFT_NODE_TOKEN);
  // Nothing that starts from here on inherits it.
  delete process.env.SHIFT_NODE_TOKEN;
  const supervisor = await Supervisor.open(config);
  let asked = 0;
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      // A second one means now. The next start ends what is left.
      if (asked++) process.exit(1);
      supervisor.drain();
    });
  info("Ready", {
    version: release.version,
    url: config.SHIFT_URL,
    slots: config.SHIFT_NODE_SLOTS,
    isolation: config.SHIFT_NODE_ISOLATION,
  });
  await supervisor.run();
  info("Stopped");
  process.exit(0);
} catch (error) {
  warn("The node stopped", { error: reason(error) });
  process.exit(1);
}
