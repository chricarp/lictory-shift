import type { RunResult } from "../proc.ts";
import type { Sandbox, Service } from "./sandbox.ts";

/**
 * A service starts as root and becomes a user of its own, as the usual images do, and needs these few
 * rights for it. It has the job's network, so it reaches what the job reaches and nobody else sees it.
 */
const confined = [
  "--init",
  "--cap-drop=ALL",
  ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"].map((cap) => `--cap-add=${cap}`),
  "--security-opt=no-new-privileges",
  "--pids-limit=512",
  "--memory=1g",
  "--memory-swap=1g",
  "--log-driver=json-file",
  "--log-opt=max-size=1m",
  "--ulimit=core=0",
  "--oom-score-adj=500",
];
const READY_MS = 90_000;
const answers = `
const net = require("node:net");
const until = Date.now() + ${READY_MS};
(function look() {
  const socket = net.connect(Number(process.argv[1]), "127.0.0.1", () => process.exit(0));
  socket.on("error", () => (Date.now() > until ? process.exit(1) : setTimeout(look, 200)));
})();
`;

/** Starts what a project's jobs need beside them and waits until all of it answers. */
export async function startServices(
  input: {
    run(args: string[], minutes: number): Promise<RunResult>;
    refresh(image: string): Promise<void>;
    /** The job's container. */
    job: string;
    labels: string[];
    sandbox: Sandbox;
  },
  services: Service[],
): Promise<void> {
  const { run, refresh, job, labels, sandbox } = input;
  // No slow pull can start a container after another service failed and cleanup ran.
  await Promise.all(
    services.map(({ image, label }) =>
      refresh(image).catch((error: Error) => {
        throw new Error(`The service ${label} (${image}) did not start. ${error.message}`);
      }),
    ),
  );
  // Wait for all creates before releasing the sandbox.

  const results = await Promise.allSettled(
    services.map(async ({ label, image, port, environment }, i) => {
      const name = `${job}-service-${i + 1}`;
      const fail = (why: string) => new Error(`The service ${label} (${image}) ${why}`);
      const variables = Object.entries(environment).map(([k, v]) => `--env=${k}=${v}`);
      const started = await run(
        [
          "run",
          "--detach",
          `--name=${name}`,
          `--network=container:${job}`,
          ...confined,
          ...labels,
          ...variables,
          image,
        ],
        5,
      );
      if (started.code !== 0) throw fail(`did not start: ${started.stderr.trim().slice(-300)}`);
      const answered = sandbox
        .run([sandbox.engine[0]!, "-e", answers, String(port)], {
          cwd: sandbox.paths.root,
          timeoutMs: READY_MS + 10_000,
        })
        .then(({ code }) => code === 0 && "ready");
      // Its end is known sooner than that nothing answers.
      const over = run(["wait", name], 2).then(() => "ended" as const);
      const became = await Promise.race([answered, over]);
      if (became === "ready") return;
      const said = await run(["logs", "--tail=20", name], 1);
      throw fail(
        `${became === "ended" ? "ended" : `does not answer on port ${port}`}. ${`${said.stdout}${said.stderr}`.trim().slice(-600)}`,
      );
    }),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
}
