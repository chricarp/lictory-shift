import type { RunResult } from "../proc.ts";
import type { Sandbox, Service } from "./sandbox.ts";

const limits = [
  "--pids-limit=512",
  "--memory=1g",
  "--memory-swap=1g",
  "--log-driver=json-file",
  "--log-opt=max-size=1m",
];
/** The images Shift chose need no more rights than an agent. Their data goes to the volume each declares. */
const usual = [
  "--read-only",
  ...["/tmp", "/var/run/postgresql", "/var/run/mysqld"].map(
    (path) => `--tmpfs=${path}:rw,nosuid,nodev,noexec,size=256m,mode=1777`,
  ),
];
/** Any other may start as root, become a user of its own and write where it likes in its container. */
const named = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"].map(
  (right) => `--cap-add=${right}`,
);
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
    /** What holds the job holds these too. */
    held: string[];
    labels: string[];
    sandbox: Sandbox;
  },
  services: Service[],
): Promise<void> {
  const { run, refresh, job, held, labels, sandbox } = input;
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
    services.map(async ({ label, image, port, environment, user }, i) => {
      const name = `${job}-service-${i + 1}`;
      const fail = (why: string) => new Error(`The service ${label} (${image}) ${why}`);
      const variables = Object.entries(environment).map(([k, v]) => `--env=${k}=${v}`);
      const started = await run(
        [
          "run",
          "--detach",
          `--name=${name}`,
          // It reaches what the job reaches, and nobody else sees it.
          `--network=container:${job}`,
          ...held,
          ...limits,
          ...(user ? [`--user=${user}`, ...usual] : named),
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
