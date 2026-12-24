import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, test } from "vitest";

// The scripts with a Docker that only writes down what it is asked. `deploy.test.ts` has a real one.
const deploy = fileURLToPath(new URL("../deploy", import.meta.url));
let root: string;
let home: string;
let bin: string;
const program = (name: string, text: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${text}`);
  chmodSync(join(bin, name), 0o755);
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "shift-deploy-"));
  bin = join(root, "bin");
  mkdirSync(bin);
  program(
    "docker",
    `echo "$*" >> "${root}/asked"
case "$*" in
  *"up --detach --wait --wait-timeout"*)
    # Whoever runs setup.sh.
    if [ -e "${root}/signal" ]; then signal=$(cat "${root}/signal"); rm "${root}/signal"; kill -"$signal" "$(ps -o ppid= -p $PPID | tr -d ' ')"; fi
    [ ! -e "${root}/broken" ] || ! grep -q "^SHIFT_IMAGE=.*:$(cat "${root}/broken")$" .env ;;
  *pg_dump*|*"client dump"*) [ ! -e "${root}/no-dump" ] && echo "dump of $(cat VERSION)" ;;
  # Another hub notes a new time whenever one looks.
  *"client sql select at"*) if [ -e "${root}/other-hub" ]; then wc -l < "${root}/asked"; else echo then; fi ;;
  *"client load"*) [ ! -e "${root}/damaged" ] && cat > "${root}/restored" ;;
  *db/check.ts*) if [ -e "${root}/unfit" ]; then echo "Use another one." >&2; exit 1; elif [ -e "${root}/restored" ]; then echo ready; else echo empty; fi ;;
  *"ps --all --quiet postgres"*) [ ! -e "${root}/bundled" ] || echo postgres ;;
  info) [ ! -e "${root}/not-allowed" ] ;;
  *pg_restore*) cat > "${root}/restored"; [ ! -e "${root}/damaged" ] ;;
  *"exec -T hub node"*) if [ -e "${root}/owner" ]; then echo '{"needsSetup":false}'; else echo '{"needsSetup":true}'; fi ;;
  *"logs hub"*) echo "Set up Lictory Shift at $(sed -n 's/^SHIFT_URL=//p' .env)/setup#token=t0k" ;;
  *"ps --quiet"*) [ -e "${root}/stopped" ] || echo running ;;
  *"up --detach --wait postgres"*) [ ! -e "${root}/no-database" ] ;;
  *"select 1 from pg_database"*) echo 1 ;;
  *"select count(*) from pg_class"*) if [ -e "${root}/earlier" ]; then echo 7; else echo 0; fi ;;
esac
`,
  );
  program("id", "echo 0");
  program("sleep", "");
  program("cosign", `echo "$*" >> "${root}/asked"; [ ! -e "${root}/forged" ]`);
  program("systemctl", `echo "$*" >> "${root}/asked"`);
  // Units go to /etc.
  program("tee", `[ ! -e "${root}/no-units" ] && cat > "${root}/$(basename "$1")"`);
  program(
    "curl",
    `case "$*" in *readyz*) [ ! -e "${root}/away" ] || exit 7; echo '{"ok":true}'; exit 0 ;; esac; exit 22\n`,
  );
  home = release("1.0.0", root);
});
function release(version: string, to: string): string {
  const folder = join(root, `made-${version}`);
  execFileSync("sh", [join(deploy, "archive.sh"), version, folder], { stdio: "ignore" });
  execFileSync("tar", ["-xzf", join(folder, "lictory-shift.tar.gz"), "-C", to]);
  return join(to, "lictory-shift");
}
const sh = (script: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync("sh", [join(home, script), ...args], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: root },
    encoding: "utf8",
    input: "",
  });
  return { status, said: stdout + stderr };
};
const env = () =>
  Object.fromEntries(
    readFileSync(join(home, ".env"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
const asked = () => readFileSync(join(root, "asked"), "utf8");

test("the first start pins the version, makes keys only their owner reads, and ends with the link", () => {
  const { status, said } = sh("setup.sh", "https://shift.example.com/", "--proxy");
  expect(status).toBe(0);
  expect(said).toContain("https://shift.example.com/setup#token=t0k");
  expect(asked()).toContain("enable --now lictory-shift-backup.timer");
  const unit = readFileSync(join(root, "lictory-shift-backup.service"), "utf8");
  expect(unit).toContain(home);
  // A copy that hangs must not be the last backup there ever is.
  expect(unit).toMatch(/^TimeoutStartSec=\d+h$/m);
  expect(env()).toMatchObject({
    SHIFT_URL: "https://shift.example.com",
    SHIFT_DOMAIN: "shift.example.com",
    SHIFT_IMAGE: "ghcr.io/chricarp/lictory-shift:1.0.0",
    COMPOSE_PROFILES: "database,proxy",
    SHIFT_DATABASE_URL: expect.stringMatching(
      /^postgres:\/\/shift:[0-9a-f]{64}@postgres:5432\/shift$/,
    ),
    SHIFT_BIND: "127.0.0.1:4800",
    SHIFT_PROXY_HOPS: "1",
    SHIFT_ENCRYPTION_KEY: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(statSync(join(home, ".env")).mode & 0o077).toBe(0);
  expect(said).not.toContain(env().SHIFT_ENCRYPTION_KEY);
});
test("a new address is taken, everything else stays, and both are said", () => {
  sh("setup.sh", "https://shift.example.com", "--proxy");
  const before = env();
  writeFileSync(join(root, "owner"), "");
  const { status, said } = sh("setup.sh", "https://work.example.com");
  expect(status).toBe(0);
  expect(env()).toEqual({
    ...before,
    SHIFT_URL: "https://work.example.com",
    SHIFT_DOMAIN: "work.example.com",
  });
  expect(said).toContain("https://shift.example.com -> https://work.example.com");
  // There is an owner: no link to make another, but never silence.
  expect(said).not.toContain("token=");
  expect(said.trim().split("\n").at(-1)).toContain("https://work.example.com");
});
/** A `tailscale` that keeps what it serves on port 443, as the real one prints it. */
function tailscale(certificates = true) {
  program(
    "tailscale",
    `case "$*" in
  "status --json"*) [ ! -e "${root}/no-tailnet" ] || exit 1; cat <<'J'
{
  "BackendState": "Running",
  "Self": { "ID": "1", "HostName": "hub", "DNSName": "hub.tail1.ts.net.", "CapMap": { "ssh": null } },
  "CertDomains": ${certificates ? '["hub.tail1.ts.net"]' : "null"}
}
J
  ;;
  "serve status --json") cat "${root}/serving" 2>/dev/null || echo '{}' ;;
  "serve --https=443 --set-path=/ off") rm "${root}/serving" ;;
  "serve --bg --https=443 "*) echo '{ "TCP": { "443": { "HTTPS": true } }, "Web": { "hub.tail1.ts.net:443": { "Handlers": { "/": { "Proxy": "'"$4"'" } } } } }' > "${root}/serving" ;;
esac`,
  );
}
const serving = () => readFileSync(join(root, "serving"), "utf8");

test("on a tailnet the address is the server's name there, and nothing else is opened", () => {
  tailscale();
  expect(sh("setup.sh", "https://shift.example.com", "--tailscale").status).toBe(1);
  expect(sh("setup.sh", "--tailscale").status).toBe(0);
  expect(env()).toMatchObject({
    SHIFT_URL: "https://hub.tail1.ts.net",
    SHIFT_BIND: "127.0.0.1:4800",
    SHIFT_PROXY_HOPS: "1",
    COMPOSE_PROFILES: "database",
  });
  expect(serving()).toContain("http://127.0.0.1:4800");
  // It is remembered, and an update goes through while Tailscale is away.
  rmSync(join(root, "serving"));
  writeFileSync(join(root, "no-tailnet"), "");
  expect(sh("setup.sh").status).toBe(0);
  expect(serving()).toContain("http://127.0.0.1:4800");
  // Another address needs a word on how it is reached. Then the tailnet no longer serves it.
  expect(sh("setup.sh", "https://shift.example.com").status).toBe(1);
  expect(sh("setup.sh", "https://shift.example.com", "--proxy").status).toBe(0);
  expect(existsSync(join(root, "serving"))).toBe(false);
  expect(env()).toMatchObject({ SHIFT_URL: "https://shift.example.com", SHIFT_TAILSCALE: "" });
});
test("a tailnet without certificates is refused, and what it serves already stays", () => {
  tailscale(false);
  expect(sh("setup.sh", "--tailscale").status).toBe(1);
  expect(existsSync(join(home, ".env"))).toBe(false);
  tailscale();
  const other =
    '{"Web":{"hub.tail1.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:9000"}}}}}';
  writeFileSync(join(root, "serving"), other);
  expect(sh("setup.sh", "--tailscale").status).toBe(1);
  expect(serving()).toBe(other);
});
test("without an address it starts what is there, and has nothing to start the first time", () => {
  expect(sh("setup.sh").status).toBe(64);
  sh("setup.sh", "http://localhost:4900");
  const before = env();
  expect(before).toMatchObject({ SHIFT_BIND: "127.0.0.1:4900", SHIFT_PROXY_HOPS: "0" });
  expect(sh("setup.sh").status).toBe(0);
  expect(env()).toEqual(before);
});
test("an address on a private network may be plain HTTP, one on the internet may not", () => {
  for (const url of ["http://shift.example.com", "http://203.0.113.7:4800", "http://10.evil.com/x"])
    expect(sh("setup.sh", url).status, url).toBe(1);
  expect(existsSync(join(home, ".env"))).toBe(false);
  expect(sh("setup.sh", "http://192.168.1.20:4800").status).toBe(0);
  expect(env()).toMatchObject({ SHIFT_BIND: "0.0.0.0:4800", SHIFT_PROXY_HOPS: "0" });
});
test("what an operator chose survives: the port, an image of their own", () => {
  sh("setup.sh", "https://shift.example.com");
  const file = join(home, ".env");
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .replace(/SHIFT_BIND=.*/, "SHIFT_BIND=10.0.0.4:9000")
      .replace(/SHIFT_IMAGE=.*/, "SHIFT_IMAGE=registry.example.com/shift:7"),
  );
  sh("setup.sh", "https://work.example.com");
  expect(env()).toMatchObject({
    SHIFT_BIND: "10.0.0.4:9000",
    SHIFT_IMAGE: "registry.example.com/shift:7",
  });
});
test("a server that takes no units still gets its link", () => {
  writeFileSync(join(root, "no-units"), "");
  const { status, said } = sh("setup.sh", "https://shift.example.com");
  expect(status).toBe(0);
  expect(said).toContain("https://shift.example.com/setup#token=t0k");
  expect(said).toContain(join(home, "backup.sh"));
  expect(asked()).not.toContain("enable --now");
});
test("somebody who may not use Docker hears it before anything is written", () => {
  writeFileSync(join(root, "not-allowed"), "");
  const { status, said } = sh("setup.sh", "https://shift.example.com");
  expect(status).toBe(1);
  expect(said).toContain("sudo");
  expect(existsSync(join(home, ".env"))).toBe(false);
});
test("a start that fails shows the log and fails", () => {
  writeFileSync(join(root, "broken"), "1.0.0");
  const { status, said } = sh("setup.sh", "https://shift.example.com");
  expect(status).toBe(1);
  expect(asked()).toContain("logs --no-log-prefix --tail 20 hub");
  expect(said).toContain("docker compose logs");
});

const backup = () => {
  sh("setup.sh", "https://shift.example.com", "--proxy");
  sh("backup.sh", join(root, "saved.tar"));
  return { saved: join(root, "saved.tar"), before: env() };
};
/** Another machine, where only the release was unpacked. */
const elsewhere = () => {
  home = join(root, "elsewhere");
  cpSync(join(root, "lictory-shift"), home, {
    recursive: true,
    filter: (path) => !/\/(?:\.env|ca\.pem)$/.test(path),
  });
};
test("a backup holds no key, says which one it needs, and restores on a new machine that has it", () => {
  const { saved, before } = backup();
  expect(statSync(saved).mode & 0o077).toBe(0);
  const inside = execFileSync("tar", ["-xOf", saved], { encoding: "utf8" });
  for (const name of ["SHIFT_ENCRYPTION_KEY", "SHIFT_SECRET"])
    expect(inside).not.toContain(before[name]);
  elsewhere();
  const refused = sh("restore.sh", saved);
  expect(refused.status).toBe(1);
  expect(refused.said).toMatch(/SHIFT_ENCRYPTION_KEY \([0-9a-f]{8}\) SHIFT_SECRET/);
  expect(asked()).not.toContain("drop database");
  const keys = (secret: string) =>
    `SHIFT_ENCRYPTION_KEY=${before.SHIFT_ENCRYPTION_KEY}\nSHIFT_SECRET=${secret}\n`;
  writeFileSync(join(home, ".env"), keys("another"));
  expect(sh("restore.sh", saved).said).not.toContain("SHIFT_ENCRYPTION_KEY (");
  writeFileSync(join(home, ".env"), keys(before.SHIFT_SECRET!));
  expect(sh("restore.sh", saved).status).toBe(0);
  expect(env()).toEqual(before);
  expect(env().COMPOSE_PROFILES).toBe("database,proxy");
  expect(readFileSync(join(root, "restored"), "utf8")).toBe("dump of 1.0.0\n");
});
test("the nightly backup keeps the newest 14 and notes for the hub how it went", () => {
  backup();
  const folder = join(home, "backups");
  mkdirSync(folder, { recursive: true });
  for (let day = 10; day < 30; day++)
    writeFileSync(join(folder, `lictory-shift-2026-01-${day}-030000.tar`), "");
  writeFileSync(join(folder, "before-1.1.0-2026-01-01-030000.tar"), "");
  writeFileSync(join(folder, "before-restore-2026-01-02-030000.tar"), "");
  const own = ["before-reorg-2026-01-01-030000.tar", "lictory-shift-2026-01-10-030000-keep.tar"];
  for (const name of own) writeFileSync(join(folder, name), "");
  const noted = (id: string) => asked().includes(`values ('${id}')`);
  expect(sh("backup.sh").status).toBe(0);
  const left = readdirSync(folder)
    .filter((name) => !own.includes(name))
    .toSorted();
  expect(left).toHaveLength(14);
  expect(left[0]).toBe("lictory-shift-2026-01-17-030000.tar");
  expect(noted("backup")).toBe(true);
  expect(noted("backup-failed")).toBe(false);

  writeFileSync(join(root, "no-dump"), "");
  expect(sh("backup.sh").status).toBe(1);
  expect(noted("backup-failed")).toBe(true);
  expect(readdirSync(folder).toSorted()).toEqual([...own, ...left].toSorted());
});
test("the nightly backup goes somewhere else too, and one that does not get there has failed", () => {
  backup();
  const setting = (command: string) =>
    writeFileSync(
      join(home, ".env"),
      [
        ...readFileSync(join(home, ".env"), "utf8")
          .split("\n")
          .filter((line) => line && !line.startsWith("SHIFT_BACKUP_COMMAND=")),
        `SHIFT_BACKUP_COMMAND=${command}\n`,
      ].join("\n"),
    );
  const away = join(root, "other machine");
  mkdirSync(away);
  setting(`cp {} '${away}'`);
  expect(sh("backup.sh").status).toBe(0);
  expect(readdirSync(away)).toEqual(readdirSync(join(home, "backups")));
  expect(asked()).not.toContain("values ('backup-failed')");
  for (const command of ["false {}", "cp nowhere"]) {
    writeFileSync(join(root, "asked"), "");
    setting(command);
    expect(sh("backup.sh").status, command).toBe(1);
    expect(asked()).toContain("values ('backup-failed')");
    expect(asked()).not.toContain("values ('backup')");
  }
});
test("a backup with its keys restores alone", () => {
  const { before } = backup();
  const all = join(root, "all.tar");
  expect(sh("backup.sh", all, "--with-keys").status).toBe(0);
  elsewhere();
  expect(sh("restore.sh", all).status).toBe(0);
  expect(env()).toEqual(before);
});
test("a restore over something asks first, and saves it", () => {
  const { saved } = backup();
  sh("setup.sh", "https://work.example.com");
  expect(sh("restore.sh", saved).status).toBe(1);
  expect(env().SHIFT_URL).toBe("https://work.example.com");
  expect(sh("restore.sh", saved, "--yes").status).toBe(0);
  expect(env().SHIFT_URL).toBe("https://shift.example.com");
  expect(readdirSync(join(home, "backups"))).toEqual([expect.stringMatching(/^before-restore-/)]);
});
test("what is here stays until the backup is in and Shift runs with it", () => {
  const { saved } = backup();
  sh("setup.sh", "https://work.example.com");
  const before = env();
  const restore = () => {
    writeFileSync(join(root, "asked"), "");
    return sh("restore.sh", saved, "--yes");
  };
  const kept = () => {
    expect(env()).toEqual(before);
    expect(asked()).not.toMatch(/rename to|drop database (?!if exists shift_restored)/);
    // The hub that ran goes on.
    expect(asked()).toMatch(/start hub\n$/);
  };
  for (const problem of ["no-database", "damaged"]) {
    writeFileSync(join(root, problem), "");
    const { status, said } = restore();
    expect(status).toBe(1);
    expect(said).toContain("Nothing changed.");
    kept();
    rmSync(join(root, problem));
  }
  // It goes in, but the hub does not start with it: both databases are there.
  writeFileSync(join(root, "broken"), "1.0.0");
  const failed = restore();
  expect(failed.status).toBe(1);
  expect(asked()).toMatch(/rename to shift_before_\d+/);
  expect(asked()).not.toMatch(/drop database shift_before/);
  expect(failed.said).toMatch(/shift_before_\d+.*restore\.sh backups\/before-restore-/s);
  rmSync(join(root, "broken"));
  expect(restore().status).toBe(0);
  const order = [
    "stop hub",
    "pg_dump",
    "pg_restore",
    "rename to",
    "--wait-timeout",
    "drop database shift_before",
  ];
  const at = order.map((step) => asked().indexOf(step));
  expect(at).not.toContain(-1);
  expect(at).toEqual(at.toSorted((a, b) => a - b));
});
test("a database of an earlier installation is kept", () => {
  const { before, saved } = backup();
  writeFileSync(join(root, "earlier"), "");
  elsewhere();
  writeFileSync(
    join(home, ".env"),
    `SHIFT_ENCRYPTION_KEY=${before.SHIFT_ENCRYPTION_KEY}\nSHIFT_SECRET=${before.SHIFT_SECRET}\n`,
  );
  const { status, said } = sh("restore.sh", saved);
  expect(status).toBe(0);
  expect(said).toMatch(/kept as shift_before_/);
  expect(asked()).not.toMatch(/drop database shift_before/);
});
test("a file that is no backup changes nothing", () => {
  const { before } = backup();
  const other = join(root, "other.tar");
  execFileSync("tar", ["-cf", other, "-C", bin, "curl"]);
  expect(sh("restore.sh", other, "--yes").status).toBe(1);
  expect(sh("restore.sh", join(home, "setup.sh"), "--yes").status).toBe(1);
  expect(env()).toEqual(before);
  expect(asked()).not.toContain("drop database");
});

const next = (version: string) => {
  release(version, mkdtempSync(join(root, "next-")));
  writeFileSync(join(root, `made-${version}`, "attestation.json"), "{}");
  return join(root, `made-${version}`, "lictory-shift.tar.gz");
};
test("an update saves first, then brings the new files and image, and keeps what is one's own", () => {
  const { before } = backup();
  writeFileSync(join(home, "ca.pem"), "a company's authority");
  expect(sh("update.sh", next("1.1.0")).status).toBe(0);
  const { SHIFT_IMAGE, SHIFT_CA: _, ...rest } = env();
  expect(SHIFT_IMAGE).toBe("ghcr.io/chricarp/lictory-shift:1.1.0");
  expect(before).toMatchObject(rest);
  expect(readFileSync(join(home, "ca.pem"), "utf8")).toBe("a company's authority");
  expect(readdirSync(join(home, "backups"))).toHaveLength(1);
  // The long download comes while the hub still runs.
  const order = ["pull --quiet", "stop hub", "pg_dump", "up --detach"].map((step) =>
    asked().lastIndexOf(step),
  );
  expect(order).toEqual(order.toSorted((a, b) => a - b));
  expect(sh("update.sh", next("1.1.0")).said).toContain("already");
});
test("an update says when the version is older", () => {
  backup();
  for (const version of ["1.1.0-rc.1", "1.1.0", "1.10.0"])
    expect(sh("update.sh", next(version)).said).not.toContain("older");
  for (const version of ["1.9.0", "1.9.0-rc.2"])
    expect(sh("update.sh", next(version)).said).toContain(`${version} is older`);
});
test("a version that does not start goes back to the one before, data included", () => {
  const { before } = backup();
  writeFileSync(join(root, "broken"), "1.1.0");
  expect(sh("update.sh", next("1.1.0")).status).toBe(1);
  expect(readFileSync(join(home, "VERSION"), "utf8").trim()).toBe("1.0.0");
  expect(env()).toEqual(before);
  expect(readFileSync(join(root, "restored"), "utf8")).toBe("dump of 1.0.0\n");
  expect(updates()).toMatch(/ 1\.0\.0 -> 1\.1\.0 .*\n.* 1\.1\.0 -> 1\.0\.0 went back\n$/);
});
test("an update that is cut off goes back, or is simply done again", () => {
  const { before } = backup();
  const version = () => readFileSync(join(home, "VERSION"), "utf8").trim();
  const program = (name: string, text: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const file = next("1.1.0");
  // A full disk stops it while everything still runs.
  program("cp", `case "$*" in *compose.yaml.next) exit 1 ;; esac; exec /bin/cp "$@"`);
  expect(sh("update.sh", file).status).toBe(1);
  expect(asked()).not.toContain("stop hub");
  rmSync(join(bin, "cp"));
  // In the middle of the new files, and while the new version starts.
  program(
    "mv",
    `case "$*" in *"compose.yaml.next compose.yaml") exit 1 ;; esac; exec /bin/mv "$@"`,
  );
  expect(sh("update.sh", file).status).toBe(1);
  rmSync(join(bin, "mv"));
  expect([version(), env()]).toEqual(["1.0.0", before]);
  for (const signal of ["TERM", "HUP"]) {
    writeFileSync(join(root, "signal"), signal);
    writeFileSync(join(root, "asked"), "");
    expect(sh("update.sh", file).status).toBe(1);
    expect([version(), env()]).toEqual(["1.0.0", before]);
    expect(asked().lastIndexOf("--wait-timeout")).toBeGreaterThan(asked().indexOf("pg_restore"));
  }
  // The power went, and nothing could go back.
  writeFileSync(join(root, "signal"), "KILL");
  sh("update.sh", file);
  expect(version()).toBe("1.0.0");
  expect(sh("update.sh", file).status).toBe(0);
  expect(version()).toBe("1.1.0");
  expect(readdirSync(home).filter((name) => name.endsWith(".next"))).toEqual([]);
});
test("an update takes only a file that is what its release says", () => {
  backup();
  const file = next("1.1.0");
  const sums = join(file, "../SHA256SUMS");
  const right = readFileSync(sums, "utf8");
  writeFileSync(
    sums,
    right.replace(/^./, (c) => (c === "0" ? "1" : "0")),
  );
  expect(sh("update.sh", file).status).toBe(1);
  rmSync(sums);
  expect(sh("update.sh", file).status).toBe(1);
  expect(asked()).not.toContain("stop hub");

  // Somebody who replaced both files cannot replace who signed them, and gains nothing by leaving it out.
  writeFileSync(sums, right);
  writeFileSync(join(root, "forged"), "");
  expect(sh("update.sh", file).status).toBe(1);
  rmSync(join(root, "forged"));
  const proof = join(file, "../attestation.json");
  rmSync(proof);
  expect(sh("update.sh", file).status).toBe(1);
  expect(asked()).not.toContain("stop hub");
  writeFileSync(proof, "{}");
  expect(sh("update.sh", file).status).toBe(0);
  expect(asked()).toContain("workflows/shift-release.yml@refs/tags/shift-v");
  expect(updates()).toMatch(/ 1\.0\.0 -> 1\.1\.0 sha256:[0-9a-f]{64} cosign\n$/);
});
const updates = () => readFileSync(join(home, "updates.log"), "utf8");
test("without a way to check who built it, only --unverified updates, and that is kept", () => {
  backup();
  const file = next("1.1.0");
  rmSync(join(file, "../attestation.json"));
  // A machine with neither program.
  const tools = join(root, "tools");
  mkdirSync(tools);
  for (const name of readdirSync("/usr/bin"))
    if (!["cosign", "gh"].includes(name)) symlinkSync(join("/usr/bin", name), join(tools, name));
  rmSync(join(bin, "cosign"));
  const update = (...args: string[]) =>
    spawnSync("sh", [join(home, "update.sh"), ...args], {
      env: { PATH: `${bin}:${tools}`, HOME: root },
      encoding: "utf8",
    });
  const refused = update(file);
  expect(refused.status).toBe(1);
  expect(refused.stderr.trim().split("\n")).toHaveLength(1);
  expect(asked()).not.toContain("stop hub");
  expect(existsSync(join(home, "updates.log"))).toBe(false);
  expect(update("--unverified", file).status).toBe(0);
  expect(updates()).toMatch(/ unverified\n$/);
});
test("a release names its images by digest", () => {
  const folder = join(root, "digests");
  const [hub, engine] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
  execFileSync("sh", [join(deploy, "archive.sh"), "2.0.0", folder, hub, engine]);
  execFileSync("tar", ["-xzf", join(folder, "lictory-shift.tar.gz"), "-C", root]);
  sh("setup.sh", "https://shift.example.com");
  expect(env().SHIFT_IMAGE).toBe(`ghcr.io/chricarp/lictory-shift:2.0.0@${hub}`);
  const trial = readFileSync(join(folder, "try.sh"), "utf8");
  expect(trial).toContain(`lictory-shift:$VERSION@${hub}}`);
  expect(trial).toContain(`lictory-shift-engine:$VERSION@${engine}}`);
});
test("an update that cannot be downloaded changes nothing", () => {
  const { before } = backup();
  expect(sh("update.sh", "9.9.9").status).toBe(1);
  expect(env()).toEqual(before);
  expect(asked()).not.toContain("stop hub");
});

test("rollback uses the original scripts and survives an interrupted start followed by a failed one", () => {
  const { before } = backup();
  const file = next("1.1.0");
  const script = join(home, "setup.sh");
  const original = readFileSync(script, "utf8") + "\n# previous release\n";
  writeFileSync(script, original);
  writeFileSync(join(home, "notes.next"), "operator");
  writeFileSync(join(root, "signal"), "KILL");
  sh("update.sh", file);
  writeFileSync(join(root, "broken"), "1.1.0");
  expect(sh("update.sh", file).status).toBe(1);
  expect(env()).toEqual(before);
  expect(readFileSync(script, "utf8")).toBe(original);
  expect(readFileSync(join(home, "notes.next"), "utf8")).toBe("operator");
  rmSync(join(root, "broken"));
  expect(sh("update.sh", file).status).toBe(0);
  expect(env().SHIFT_IMAGE).toMatch(/:1\.1\.0$/);
});

test("every installation rename can be interrupted and resumed from the same backup", () => {
  backup();
  const file = next("1.1.0");
  const mv = join(bin, "mv");
  writeFileSync(
    mv,
    `#!/bin/sh
/bin/mv "$@" || exit 1
case "$1" in
  .shift-update/*.next) kill -KILL "$PPID" ;;
esac
`,
  );
  chmodSync(mv, 0o755);
  for (let n = 0; n < 20; n++) {
    const { status } = sh("update.sh", file);
    if (status === 0) break;
    expect(status).toBeNull();
  }
  expect(readFileSync(join(home, "VERSION"), "utf8").trim()).toBe("1.1.0");
  expect(env().SHIFT_IMAGE).toMatch(/:1\.1\.0$/);
  expect(asked().match(/pg_dump/g)).toHaveLength(2);
  expect(sh("update.sh", file).status).toBe(0);
});

test("two backups in the same second do not break each other, and one in any folder counts", () => {
  backup();
  expect(asked()).toContain("values ('backup')");
  const program = (name: string, text: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  program("date", "echo 2026-12-23-030000");
  // Both have written theirs before one of them is done.
  program("tar", `/bin/tar "$@" && /bin/sleep 0.5`);
  const { stdout } = spawnSync(
    "sh",
    ["-c", `sh backup.sh & first=$!; sh backup.sh; second=$?; wait $first; echo "$? $second"`],
    { cwd: home, env: { PATH: `${bin}:${process.env.PATH}`, HOME: root }, encoding: "utf8" },
  );
  expect(stdout).toMatch(/^0 0$/m);
  expect(readdirSync(join(home, "backups"))).toEqual(["lictory-shift-2026-12-23-030000.tar"]);
});
test("a server that cannot reach its own address is updated and restored all the same", () => {
  const { saved } = backup();
  writeFileSync(join(root, "away"), "");
  const { status, said } = sh("setup.sh");
  expect(status).toBe(0);
  expect(said).toContain("If other computers can open it, go on.");
  expect(said).toContain("https://shift.example.com/setup#token=t0k");
  expect(sh("update.sh", next("1.1.0")).status).toBe(0);
  expect(readFileSync(join(home, "VERSION"), "utf8").trim()).toBe("1.1.0");
  expect(sh("restore.sh", saved, "--yes").status).toBe(0);
  expect(asked()).toContain("drop database shift_before");
});
test("a PostgreSQL is named in one place, so the hub and the scripts use the same", () => {
  const { saved } = backup();
  const file = next("1.1.0");
  const setting = "postgres://unrelated.invalid/elsewhere";
  const refused = () => {
    for (const [script, ...args] of [
      ["setup.sh"],
      ["backup.sh"],
      ["restore.sh", saved, "--yes"],
      ["update.sh", file],
    ]) {
      const calls = asked();
      const result = sh(script!, ...args);
      expect(result.status, script).toBe(1);
      expect(result.said).not.toContain(setting);
      expect(asked()).toBe(calls);
    }
  };
  const before = readFileSync(join(home, ".env"), "utf8");
  writeFileSync(join(home, ".env"), `${before}export SHIFT_DATABASE_URL = ${setting}\n`);
  refused();
  writeFileSync(join(home, ".env"), before);
  writeFileSync(
    join(home, "compose.override.yaml"),
    `services: { hub: { environment: {\n  SHIFT_DATABASE_URL: ${setting} } } }\n`,
  );
  refused();
});

const address = "postgres://shift:synthetic@db.example.com/shift?sslmode=verify-full";
const name = (url: string, more = "") => {
  const file = join(home, ".env");
  const rest = existsSync(file)
    ? readFileSync(file, "utf8").replace(/^SHIFT_DATABASE_URL.*\n/gm, "")
    : "";
  writeFileSync(file, `${rest}${url && `SHIFT_DATABASE_URL=${url}\n`}${more}`);
};
const inside = (file: string) =>
  execFileSync("tar", ["-tf", file], { encoding: "utf8" }).includes("shift.dump");
test("a PostgreSQL of your own is checked first, and the one that comes with Shift never starts", () => {
  name(address);
  writeFileSync(join(root, "unfit"), "");
  const refused = sh("setup.sh", "https://shift.example.com");
  expect(refused.status).toBe(1);
  expect(refused.said).toMatch(/Use another one\.\n$/);
  expect(asked()).not.toContain("up --detach");
  rmSync(join(root, "unfit"));
  const { status, said } = sh("setup.sh", "--proxy");
  expect(status, said).toBe(0);
  expect(said).not.toContain("synthetic");
  expect(env()).toMatchObject({ SHIFT_DATABASE_URL: address, COMPOSE_PROFILES: "proxy" });
  expect(env()).not.toHaveProperty("POSTGRES_PASSWORD");
  // The same from a file, which may stand beside the line that setup once wrote.
  const file = join(root, "address");
  writeFileSync(file, address);
  name("postgres://shift:x@postgres:5432/shift", `SHIFT_DATABASE_URL_FILE=${file}\n`);
  expect(sh("setup.sh").status).toBe(0);
  expect(env()).toMatchObject({ SHIFT_DATABASE_URL: "", COMPOSE_PROFILES: "proxy" });
});
test("moving to a PostgreSQL of your own never leaves people with an empty Shift", () => {
  const { saved } = backup();
  writeFileSync(join(root, "bundled"), "");
  name(address);
  // The nightly one would save neither.
  expect(sh("backup.sh").status).toBe(1);
  writeFileSync(join(root, "asked"), "");
  expect(sh("setup.sh").status).toBe(1);
  expect(asked()).not.toMatch(/up --detach|rm --stop/);
  expect(sh("restore.sh", saved, "--yes").status).toBe(0);
  expect(readFileSync(join(root, "restored"), "utf8")).toBe("dump of 1.0.0\n");
  expect(env().SHIFT_DATABASE_URL).toBe(address);
  expect(asked().indexOf("rm --stop --force postgres")).toBeGreaterThan(
    asked().indexOf("--wait-timeout"),
  );
});
test("backup and restore leave a database of your own alone, unless the backup has one", () => {
  name(address);
  sh("setup.sh", "https://shift.example.com");
  const nightly = sh("backup.sh");
  expect(nightly.status, nightly.said).toBe(0);
  const [settings] = readdirSync(join(home, "backups")).map((file) => join(home, "backups", file));
  expect(inside(settings!)).toBe(false);
  expect(asked()).toContain("values ('backup')");
  const all = join(root, "all.tar");
  expect(sh("backup.sh", all, "--with-database").status).toBe(0);
  expect(inside(all)).toBe(true);

  sh("setup.sh", "https://work.example.com");
  expect(sh("restore.sh", settings!, "--yes").status).toBe(0);
  expect(env()).toMatchObject({
    SHIFT_URL: "https://shift.example.com",
    SHIFT_DATABASE_URL: address,
  });
  expect(existsSync(join(root, "restored"))).toBe(false);

  // Where the database moved, the address here is the right one. What does not go in changes nothing.
  const moved = address.replace("db.", "db2.");
  name(moved);
  const before = env();
  writeFileSync(join(root, "damaged"), "");
  writeFileSync(join(root, "asked"), "");
  expect(sh("restore.sh", all, "--yes").status).toBe(1);
  expect(env()).toEqual(before);
  expect(asked()).toMatch(/start hub\n$/);
  rmSync(join(root, "damaged"));
  expect(sh("restore.sh", all, "--yes").status).toBe(0);
  expect(env().SHIFT_DATABASE_URL).toBe(moved);
  const kept = readdirSync(join(home, "backups")).filter((file) =>
    file.startsWith("before-restore"),
  );
  expect(kept.some((file) => inside(join(home, "backups", file)))).toBe(true);

  // On a new server it still asks: the database may hold more than the backup.
  const keys = env();
  elsewhere();
  writeFileSync(
    join(home, ".env"),
    `SHIFT_ENCRYPTION_KEY=${keys.SHIFT_ENCRYPTION_KEY}\nSHIFT_SECRET=${keys.SHIFT_SECRET}\n`,
  );
  writeFileSync(join(root, "asked"), "");
  expect(sh("restore.sh", all).status).toBe(1);
  expect(asked()).not.toContain("client load");
  expect(sh("restore.sh", settings!).status).toBe(0);
});
test("an update saves a database of your own, or leaves it to your snapshot, and says so first", () => {
  name(address);
  sh("setup.sh", "https://shift.example.com");
  const before = env();
  const version = () => readFileSync(join(home, "VERSION"), "utf8").trim();
  const update = (...args: string[]) => {
    writeFileSync(join(root, "asked"), "");
    return sh("update.sh", ...args, next("1.1.0"));
  };
  writeFileSync(join(root, "no-dump"), "");
  expect(update().said).toContain("--snapshot-taken");
  expect(asked()).not.toContain("stop hub");
  rmSync(join(root, "no-dump"));

  writeFileSync(join(root, "broken"), "1.1.0");
  expect(update().status).toBe(1);
  expect([version(), env()]).toEqual(["1.0.0", before]);
  expect(readFileSync(join(root, "restored"), "utf8")).toBe("dump of 1.0.0\n");
  expect(updates()).toMatch(/went back\n$/);

  // The old one does not start on what the new one left either, so there is nothing more to try.
  rmSync(join(root, "restored"));
  writeFileSync(join(root, "broken"), "1.[01].0");
  expect(update("--snapshot-taken").status).toBe(1);
  expect([version(), env()]).toEqual(["1.0.0", before]);
  expect(asked()).not.toMatch(/client (dump|load)/);
  expect(existsSync(join(home, ".shift-update"))).toBe(false);
  expect(updates()).toMatch(/without the database\n$/);

  rmSync(join(root, "broken"));
  expect(update("--snapshot-taken").status).toBe(0);
  expect(version()).toBe("1.1.0");
});
test("while another hub uses a database of your own, nothing here starts on it or replaces it", () => {
  name(address);
  sh("setup.sh", "https://shift.example.com");
  const all = join(root, "all.tar");
  expect(sh("backup.sh", all, "--with-database").status).toBe(0);
  // It is ready now, as `check` says after this.
  expect(sh("restore.sh", all, "--yes").status).toBe(0);
  const before = env();
  writeFileSync(join(root, "other-hub"), "");
  for (const [script, ...args] of [
    ["restore.sh", all, "--yes"],
    ["update.sh", next("1.1.0")],
  ]) {
    writeFileSync(join(root, "asked"), "");
    const { status, said } = sh(script!, ...args);
    expect(status, script).toBe(1);
    expect(said).toContain("docker compose down");
    // The hub from here goes on as it was.
    expect(asked()).not.toMatch(/client (dump$|load)|--wait-timeout/m);
    expect(asked()).toMatch(/start hub\n$/);
  }
  expect(env()).toEqual(before);
  expect(readFileSync(join(home, "VERSION"), "utf8").trim()).toBe("1.0.0");
  // The hub that runs here is no other one.
  expect(sh("setup.sh").status).toBe(0);
  writeFileSync(join(root, "stopped"), "");
  writeFileSync(join(root, "asked"), "");
  expect(sh("setup.sh").status).toBe(1);
  expect(asked()).not.toContain("up --detach");
});
test("where going back fails too, the next run only finishes that", () => {
  const { before } = backup();
  const file = next("1.1.0");
  writeFileSync(join(root, "broken"), "1.1.0");
  writeFileSync(join(root, "damaged"), "");
  const failed = sh("update.sh", file);
  expect(failed.status).toBe(1);
  const [saved] = readdirSync(join(home, "backups")).filter((f) => f.startsWith("before-1.1.0"));
  expect(failed.said).toContain(saved);
  expect(failed.said).toMatch(/sh update\.sh$/m);
  expect(sh("update.sh", file).status).toBe(1);
  rmSync(join(root, "damaged"));
  writeFileSync(join(root, "asked"), "");
  expect(sh("update.sh", file).status).toBe(0);
  expect(readFileSync(join(home, "VERSION"), "utf8").trim()).toBe("1.0.0");
  expect(env()).toEqual(before);
  expect(asked()).not.toContain("pull --quiet");
});
test("--snapshot-taken is not for the database that comes with Shift", () => {
  backup();
  expect(sh("update.sh", "--snapshot-taken", next("1.1.0")).status).toBe(1);
  expect(asked()).not.toContain("stop hub");
});
