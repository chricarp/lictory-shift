import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

/** The hub's image, from `docker build -f deploy/hub/Dockerfile .`. The scripts then run for real. */
const image = process.env.SHIFT_E2E_HUB_IMAGE;
const port = process.env.SHIFT_E2E_HUB_PORT ?? "5049";
const url = `http://localhost:${port}`;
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
const sh = (script: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync("sh", [join(home, script), ...args], {
    env,
    encoding: "utf8",
    input: "",
  });
  return { status, said: stdout + stderr };
};
const call = (path: string, body?: object) => {
  const ask = () =>
    fetch(`${url}/api/${path}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: { "content-type": "application/json", origin: url },
    });
  // The connection kept from before may lead to a hub that was replaced.
  return ask().catch(ask);
};
const person = { email: "olivia@example.test", password: "a-long-synthetic-password" };
const signIn = async () => (await call("auth/sign-in/email", person)).status;

beforeAll(() => {
  if (!image) return;
  execFileSync("tar", ["-xzf", archive("1.0.0"), "-C", root]);
  writeFileSync(join(home, ".env"), `SHIFT_IMAGE=${image}\n`);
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
    const first = sh("setup.sh", url);
    expect(first.status, first.said).toBe(0);
    const token = /\/setup#token=(\S+)/.exec(first.said)![1]!;
    const made = await call("v1/setup", {
      ...person,
      token: decodeURIComponent(token),
      name: "Olivia",
      organization: "Acme",
    });
    expect(made.status, await made.clone().text()).toBeLessThan(300);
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
    const databases = () =>
      compose(
        "exec",
        "-T",
        "postgres",
        "psql",
        "-qtAU",
        "shift",
        "-c",
        "select datname from pg_database where datname like 'shift%'",
      )
        .trim()
        .split("\n");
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

    // A release whose hub ends at once.
    const next = archive("1.1.0");
    const open = join(root, "open");
    execFileSync("sh", ["-c", 'mkdir "$1" && tar -xzf "$2" -C "$1"', "sh", open, next]);
    const file = join(open, "lictory-shift/compose.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "    read_only: true\n",
        '    read_only: true\n    command: ["false"]\n',
      ),
    );
    execFileSync("tar", ["-czf", next, "-C", open, "lictory-shift"]);
    const updated = sh("update.sh", "--unverified", next);
    expect(updated.status, updated.said).toBe(1);
    expect(readFileSync(join(home, "VERSION"), "utf8").trim()).toBe("1.0.0");
    expect(await signIn(), updated.said).toBe(200);
  },
  300_000,
);
