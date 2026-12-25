import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest";

/** The hub's image, from `docker build -f deploy/hub/Dockerfile .`. The scripts then run for real. */
const image = process.env.SHIFT_E2E_HUB_IMAGE;
const port = process.env.SHIFT_E2E_HUB_PORT ?? "5049";
const here = `http://localhost:${port}`;
const root = mkdtempSync(join(tmpdir(), "shift-compose-"));
const home = join(root, "lictory-shift");
const env = { ...process.env, COMPOSE_PROJECT_NAME: `shift-e2e-${process.pid}` };
const archive = (version: string) => {
  const folder = join(root, version);
  execFileSync("sh", [
    fileURLToPath(new URL("../deploy/archive.sh", import.meta.url)),
    version,
    folder,
  ]);
  return join(folder, "lictory-shift.tar.gz");
};
const sh = (script: string, ...args: string[]) => run(home, env, script, ...args);
function run(home: string, env: NodeJS.ProcessEnv, script: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync("sh", [join(home, script), ...args], {
    env,
    encoding: "utf8",
    input: "",
  });
  return { status, said: stdout + stderr };
}
const call = (path: string, body?: object, url = here) => {
  const ask = () =>
    fetch(`${url}/api/${path}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: { "content-type": "application/json", origin: url },
    });
  // The connection kept from before may lead to a hub that was replaced.
  return ask().catch(ask);
};
const person = { email: "olivia@example.test", password: "a-long-synthetic-password" };
const signIn = async (url = here) => (await call("auth/sign-in/email", person, url)).status;
async function firstOwner(said: string, url = here) {
  const token = /\/setup#token=(\S+)/.exec(said)![1]!;
  const made = await call(
    "v1/setup",
    { ...person, token: decodeURIComponent(token), name: "Olivia", organization: "Acme" },
    url,
  );
  expect(made.status, await made.clone().text()).toBeLessThan(300);
}
/** A release whose hub runs this instead of the program. */
function broken(version: string, command: string[]) {
  const file = archive(version);
  const open = mkdtempSync(join(root, "open-"));
  execFileSync("tar", ["-xzf", file, "-C", open]);
  const compose = join(open, "lictory-shift/compose.yaml");
  writeFileSync(
    compose,
    readFileSync(compose, "utf8").replace(
      "    read_only: true\n",
      `    read_only: true\n    command: ${JSON.stringify(command).replaceAll("$", "$$$$$$$$")}\n`,
    ),
  );
  execFileSync("tar", ["-czf", file, "-C", open, "lictory-shift"]);
  execFileSync("sh", ["-c", "sha256sum lictory-shift.tar.gz > SHA256SUMS"], {
    cwd: join(file, ".."),
  });
  return file;
}
/** A version that changes the database and ends. */
const change = [
  "node",
  "-e",
  `const { default: postgres } = await import("/app/hub/node_modules/postgres/src/index.js");
const sql = postgres(process.env.SHIFT_DATABASE_URL);
await sql.begin(async (tx) => {
  await tx\`create table if not exists of_the_next_version (organization_id text references organization)\`;
  await tx\`insert into drizzle.__drizzle_migrations (hash, created_at) select 'next', max(created_at) + 1 from drizzle.__drizzle_migrations\`;
});
process.exit(1);`,
];

beforeAll(() => {
  if (!image) return;
  execFileSync("tar", ["-xzf", archive("1.0.0"), "-C", root]);
  writeFileSync(join(home, ".env"), `SHIFT_IMAGE=${image}\nSHIFT_WORKSPACE_DOMAIN=jobs.test\n`);
});
afterAll(() => {
  if (image)
    execFileSync("docker", ["compose", "down", "--volumes", "--timeout", "5"], {
      cwd: home,
      env,
      stdio: "ignore",
    });
}, 60_000);

test.skipIf(!image)(
  "a hub is set up, saved, lost, restored and survives an update that does not start",
  async () => {
    const first = sh("setup.sh", here);
    expect(first.status, first.said).toBe(0);
    await firstOwner(first.said);
    expect(await signIn()).toBe(200);
    expect(sh("setup.sh").said).not.toContain("token=");

    const saved = join(root, "saved.tar");
    expect(sh("backup.sh", saved).status).toBe(0);
    execFileSync("docker", ["compose", "down", "--volumes", "--timeout", "5"], {
      cwd: home,
      env,
      stdio: "ignore",
    });
    const restored = sh("restore.sh", saved, "--yes");
    expect(restored.status, restored.said).toBe(0);
    expect(await signIn()).toBe(200);

    // With everything stopped, a damaged backup leaves what is here, and what is here is saved first.
    const compose = (...args: string[]) =>
      execFileSync("docker", ["compose", ...args], {
        cwd: home,
        env,
        encoding: "utf8",
        stdio: "pipe",
      });
    const sql = (statement: string) =>
      compose("exec", "-T", "postgres", "psql", "-qtAU", "shift", "-c", statement).trim();
    const databases = () =>
      sql("select datname from pg_database where datname like 'shift%'").split("\n");
    const damaged = join(root, "damaged");
    execFileSync("sh", ["-c", 'mkdir "$1" && tar -xf "$2" -C "$1"', "sh", damaged, saved]);
    const dump = readFileSync(join(damaged, "shift.dump"));
    writeFileSync(join(damaged, "shift.dump"), dump.subarray(0, dump.length * 0.7));
    execFileSync("tar", ["-cf", `${damaged}.tar`, "-C", damaged, "."]);
    compose("stop");
    const refused = sh("restore.sh", `${damaged}.tar`, "--yes");
    expect(refused.status).toBe(1);
    expect(refused.said).toContain("Nothing changed.");
    expect(databases()).toEqual(["shift"]);
    expect(sh("setup.sh").status).toBe(0);
    expect(await signIn()).toBe(200);
    compose("stop");
    const backups = () => readdirSync(join(home, "backups")).length;
    const had = backups();
    expect(sh("restore.sh", saved, "--yes").status).toBe(0);
    expect(backups()).toBe(had + 1);
    expect(databases()).toEqual(["shift"]);
    expect(await signIn()).toBe(200);

    const updated = sh("update.sh", "--unverified", broken("1.1.0", change));
    expect(updated.status, updated.said).toBe(1);
    expect(readFileSync(join(home, "VERSION"), "utf8").trim()).toBe("1.0.0");
    expect(await signIn(), updated.said).toBe(200);
    expect(sql("select to_regclass('of_the_next_version')")).toBe("");
    expect(databases()).toEqual(["shift"]);
    expect(readFileSync(join(home, "updates.log"), "utf8")).toMatch(/went back\n$/);
  },
  300_000,
);

test.skipIf(!image)(
  "a hub moves to a PostgreSQL of the company's, leaves its backup to them, and an update that fails goes back",
  async () => {
    const project = `shift-e2e-own-${process.pid}`;
    const env = { ...process.env, COMPOSE_PROJECT_NAME: project };
    const url = `http://localhost:${Number(port) + 1}`;
    const folder = mkdtempSync(join(root, "own-"));
    execFileSync("tar", ["-xzf", archive("1.0.0"), "-C", folder]);
    const home = join(folder, "lictory-shift");
    const file = join(home, ".env");
    const sh = (script: string, ...args: string[]) => run(home, env, script, ...args);
    const docker = (...args: string[]) =>
      execFileSync("docker", args, { cwd: home, env, encoding: "utf8", stdio: "pipe" }).trim();

    // Their server, with a certificate of their own authority and a user that may only what we ask for.
    const tls = join(folder, "tls");
    execFileSync("sh", [
      "-c",
      `mkdir "$1" && cd "$1" && umask 022 &&
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -keyout ca.key -out ca.crt -subj /CN=Northwind &&
openssl req -newkey rsa:2048 -nodes -keyout own.key -out own.csr -subj /CN=db.northwind.test &&
echo subjectAltName=DNS:db.northwind.test > names &&
openssl x509 -req -in own.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile names -out own.crt &&
chmod 644 own.key`,
      "sh",
      tls,
    ]);
    const server = /image: &postgres (\S+)/.exec(
      readFileSync(join(home, "compose.yaml"), "utf8"),
    )![1]!;
    const own = `${project}-db`;
    onTestFinished(() => {
      spawnSync("docker", ["compose", "--profile", "*", "down", "--volumes", "--timeout", "5"], {
        cwd: home,
        env,
      });
      spawnSync("docker", ["rm", "--force", "--volumes", own]);
      spawnSync("docker", ["network", "rm", own]);
    });
    docker("network", "create", own);
    docker(
      "run",
      "--detach",
      "--name",
      own,
      "--network",
      own,
      "--network-alias",
      "db.northwind.test",
      "--env",
      "POSTGRES_PASSWORD=synthetic",
      "--volume",
      `${tls}:/tls:ro`,
      server,
      "sh",
      "-c",
      `install -o postgres -m 600 /tls/own.* /etc/ && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/etc/own.crt -c ssl_key_file=/etc/own.key`,
    );
    const sql = (database: string, statement: string) =>
      docker(
        "exec",
        own,
        "psql",
        "-h",
        "127.0.0.1",
        "-qtAU",
        "postgres",
        database,
        "-c",
        statement,
      );
    await expect.poll(() => sqlStatus(own), { timeout: 30_000 }).toBe(0);
    sql("postgres", "create role \"Shift.App\" login password 'p@ss$w%rd'");
    sql("postgres", "create database work");
    sql("postgres", 'grant create on database work to "Shift.App"');
    sql("work", 'grant create on schema public to "Shift.App"');
    writeFileSync(
      join(home, "compose.override.yaml"),
      `services: { hub: { networks: [default, db] }, client: { networks: [default, db] } }
networks: { db: { external: true, name: ${own} } }
`,
    );
    writeFileSync(join(home, "ca.pem"), readFileSync(join(tls, "ca.crt")));

    writeFileSync(file, `SHIFT_IMAGE=${image}\n`);
    const first = sh("setup.sh", url);
    expect(first.status, first.said).toBe(0);
    await firstOwner(first.said, url);

    // As docs/operate.md has it.
    docker("compose", "stop", "hub");
    const moving = join(folder, "move.tar");
    expect(sh("backup.sh", moving).status).toBe(0);
    const address =
      "postgres://Shift.App:p%40ss%24w%25rd@db.northwind.test/work?sslmode=verify-full";
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        /^SHIFT_DATABASE_URL=.*$/m,
        `SHIFT_DATABASE_URL=${address}`,
      ),
    );
    const early = sh("setup.sh");
    expect(early.status, early.said).toBe(1);
    const moved = sh("restore.sh", moving, "--yes");
    expect(moved.status, moved.said).toBe(0);
    expect(await signIn(url)).toBe(200);
    expect(docker("compose", "ps", "--all", "--services")).toBe("hub");

    // Another server that takes over too early.
    const second = join(folder, "second");
    cpSync(home, second, { recursive: true });
    const other = { ...env, COMPOSE_PROJECT_NAME: `${project}-2` };
    const refusedToo = run(second, other, "setup.sh");
    spawnSync("docker", ["compose", "down"], { cwd: second, env: other });
    expect(refusedToo.status, refusedToo.said).toBe(1);
    expect(refusedToo.said).toContain("docker compose down");
    expect(await signIn(url)).toBe(200);

    // Every night the settings, and nothing that looks like more.
    const nightly = sh("backup.sh");
    expect(nightly.status, nightly.said).toBe(0);
    const [saved] = readdirSync(join(home, "backups")).filter((f) => f.startsWith("lictory-shift"));
    const inside = execFileSync("tar", ["-tf", join(home, "backups", saved!)], {
      encoding: "utf8",
    });
    expect(inside).toContain(".env");
    expect(inside).not.toContain("shift.dump");
    expect(sql("work", "select id from worker_pass where id = 'backup'")).toBe("backup");

    const version = () => readFileSync(join(home, "VERSION"), "utf8").trim();
    const changed = () => sql("work", "select to_regclass('of_the_next_version')");
    const failed = sh("update.sh", "--unverified", broken("1.1.0", change));
    expect(failed.status, failed.said).toBe(1);
    expect(failed.said).toContain("Going back to 1.0.0");
    expect([version(), changed()], failed.said).toEqual(["1.0.0", ""]);
    expect(await signIn(url)).toBe(200);

    // With their snapshot, putting the database back is theirs.
    sql("postgres", 'alter role "Shift.App" connection limit 0');
    const refused = sh("update.sh", "--unverified", broken("1.1.0", change));
    expect(refused.status).toBe(1);
    expect(refused.said).toContain("--snapshot-taken");
    expect(await signIn(url)).toBe(200);
    sql("postgres", 'alter role "Shift.App" connection limit -1');
    const snapshot = docker(
      "exec",
      own,
      "pg_dump",
      "-U",
      "postgres",
      "-Fc",
      "-f",
      "/tmp/s",
      "work",
    );
    expect(snapshot).toBe("");
    const left = sh("update.sh", "--unverified", "--snapshot-taken", broken("1.1.0", change));
    expect(left.status).toBe(1);
    expect([version(), changed()], left.said).toEqual(["1.0.0", "of_the_next_version"]);
    docker("compose", "stop", "hub");
    sql("postgres", "drop database work with (force)");
    sql("postgres", "create database work");
    docker("exec", own, "pg_restore", "-U", "postgres", "-d", "work", "/tmp/s");
    sql("postgres", 'grant create on database work to "Shift.App"');
    const again = sh("setup.sh");
    expect(again.status, again.said).toBe(0);
    expect(await signIn(url)).toBe(200);
  },
  300_000,
);
const sqlStatus = (container: string) =>
  spawnSync("docker", [
    "exec",
    container,
    "psql",
    "-h",
    "127.0.0.1",
    "-U",
    "postgres",
    "-c",
    "select 1",
  ]).status;
