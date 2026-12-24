# Operate

Run all of this in the folder with `setup.sh`, `/opt/lictory-shift`, as whoever ran it.

## Change something

`sh setup.sh` applies whatever changed and can run at any time. It keeps the keys and says what it changes.

- **Another address:** `sh setup.sh https://work.example.com`. Then run the install command again on each machine, and
  give the new address to your code hosts' webhooks and your identity provider.
- **The proxy:** `--proxy` and `--no-proxy` are remembered.
- **Settings:** edit `.env`. What each does is in [`hub/src/config.ts`](../hub/src/config.ts). Your own changes to the
  containers go into `compose.override.yaml`, which updates leave alone.

## Back up

```sh
sh backup.sh
```

The `lictory-shift-backup.timer` installed by setup runs this every night at 03:00.
It keeps the newest 14 database and settings archives in `backups/`, including those saved before updates and restores.

**Copy them to another machine.** Give the command for that in `.env`, with `{}` where the file goes:

```sh
SHIFT_BACKUP_COMMAND=rclone copy {} offsite:lictory-shift
```

It runs after each nightly backup, as root. If it fails, the backup counts as failed. Without it Shift copies nothing.

What happened after the last backup is lost with the database: with one a night, up to a day of jobs, transcripts and
settings. Code that was pushed is in your repositories. For less, run the backup more often.

Work and alerts warn administrators when a backup fails or two days pass without one. Check `journalctl -u lictory-shift-backup`.

In it are the database, `.env`, `ca.pem`, the Compose and Caddy files and `workspace-tls`. Keep it like a password: it
holds the database's password, that of your mail server and the private key of the workspaces' certificate.

Only `SHIFT_ENCRYPTION_KEY`, `SHIFT_ENCRYPTION_KEY_OLD` and `SHIFT_SECRET` are left out, so the credentials in the
database stay unreadable. Keep them somewhere else, once: without them no backup restores. `--with-keys` puts them in.

Machines need no backup. They keep only running work, whose checkpoints are in your repositories.

With [your own PostgreSQL](#your-own-postgresql) you back up the database, and this saves only the settings.

## Restore

```sh
sh restore.sh lictory-shift-2027-01-31-030000.tar
```

Here, or on a new server where you unpacked the release and wrote the two keys into `.env`. If one is missing or another,
it says which one the backup needs. It brings back the same version, address and proxy. What is
here is saved first, and its database stays until Shift runs with the restored one. If it cannot be saved, or the backup is
damaged, nothing changes.

## Update

```sh
sh update.sh
```

It gets the latest release, or the one you name, checks it, saves everything, and starts the new version. It needs
`cosign` or `gh` to confirm that our release workflow built the file, and changes nothing otherwise.
`sh update.sh --unverified` goes on without that. `updates.log` keeps each update, the file's checksum and what confirmed it, and
each return to the version before. If it does not come
up, or you stop it halfway, it puts the old one back with its data. After a power cut, or where going back failed too, run it again: it finishes what it began. Running jobs go on meanwhile. In each pool one idle machine goes first. Once it is back, the other idle ones follow together, then busy ones one at a time. Offline machines catch up when they return.

An older version does not start on the database of a newer one. To go back, restore the backup the update made.

Without access to GitHub: `sh update.sh ./lictory-shift.tar.gz`, with `SHA256SUMS` and `attestation.json` next to it.
`cosign` and `gh` ask Sigstore for its keys. If this server cannot reach it either, check the file where you downloaded it,
[as for a first installation](install.md#on-a-server), and add `--unverified` here.

### Coding agents

Claude Code, Codex, Copilot, OpenCode and Pi have versions of their own, apart from Shift's. **Machines, Agents** shows
which one each machine has. A machine installs them from the vendor's npm package, checked against its checksum.

- **Automatic** takes the vendor's stable version, or the newest once it is two days old. The hub looks every six hours.
- A version no machine of a pool has run a job with goes to one of them first, whoever started it. The others follow
  once a job there ended well, or after an hour without one that failed because of it.
- A version that does not install, start or begin its first job stops there. The machine goes back to the one before,
  no other gets it, and whoever is on call hears of it once.
- **Update to** takes a version before its two days are over. **Fix a version** keeps one until you change it. **Go back**
  acts on all machines at once, and nothing moves after it until you take a newer version.
- Running jobs keep the version they began with. Each job's log names it.

`lictory-shift machines agents` does the same from a terminal, and `machines check`, `update`, `back`, `fix`, `automatic`
and `off` with the name of an agent.

### Plans

The same page shows where each [plan](security.md#subscriptions) is signed in. On the machine itself:

```sh
sudo lictory-shift-node sign-in            # lists the plans
sudo lictory-shift-node sign-in "Claude plan"
```

## Your own PostgreSQL

Shift runs on PostgreSQL 17 of your own, a managed one included, in place of the one it brings. It needs a database for
itself, with a user who may create in it:

```sql
create role shift login password '…';
create database shift encoding 'UTF8';
grant create on database shift to shift;
\c shift
grant create on schema public to shift;
```

Before the first `setup.sh`, write its address into `.env` in the folder with `setup.sh`, and `chmod 600 .env`:

```sh
SHIFT_DATABASE_URL=postgres://shift:password@db.example.com:5432/shift?sslmode=verify-full
```

- Special characters in the password are written as in a web address: `@` is `%40`, `$` is `%24`. `SHIFT_DATABASE_URL_FILE`
  names a file with the address instead, which user 1000 has to be able to read.
- The connection is always encrypted and the server's certificate checked. An authority of your own goes into `ca.pem`,
  next to `.env`. Many managed servers need the provider's there.
- The hub holds up to 22 connections, and they have to be direct. A pooler works only in session mode.

`setup.sh` checks all of it and starts nothing if something is missing.

**You back up the database.** The nightly backup holds only the settings, and a restore of it leaves the database alone.
`sh backup.sh file.tar --with-database` puts the database in as well; restoring that replaces what Shift keeps in yours.

**Updates** save the database from here first and put it back if the new version does not start. If it is too large for
that, take a snapshot and run `sh update.sh --snapshot-taken`. The files and settings then go back by themselves. If the
new version had already changed the database, you put your snapshot back and run `sh setup.sh`.

### Move there from the one that came with Shift

```sh
docker compose stop hub
sh backup.sh move.tar
# Now write the new SHIFT_DATABASE_URL into .env, in place of the line there.
sh restore.sh move.tar
```

People and machines notice only the pause. The old database stays in its Docker volume until you delete that.

### When the hub's server is lost

Any other server can take over, with the settings from the last nightly backup and the two keys:

```sh
sudo tar xzf lictory-shift.tar.gz -C /opt && cd /opt/lictory-shift   # the same version
sudo sh -c 'umask 077; cat > .env'                                   # SHIFT_ENCRYPTION_KEY=… and SHIFT_SECRET=…
sudo sh restore.sh lictory-shift-2027-01-31-030000.tar
```

Then point the name at it. In our trial the new hub answered 9 seconds after `restore.sh` began, with the image already
there, and a running job went on with the same agent. Nobody signs in again. One hub at a time: while the old one still
runs, the new one does not start. If the old server comes back later, run `docker compose down` there.

## Look inside

```sh
docker compose ps
docker compose logs --follow hub
```

Each line is JSON. These say what happened: `Machine lost`, `Machine back`, `Job lost its machine`, `Connection down`,
`Connection back`, `Everything stopped`, `Everything resumed`, `Sign-in refused`. A machine says why it takes no work in
**Machines** and in `journalctl -u lictory-shift-node`, also when Docker is down on it: it looks again every 15 seconds.

**Settings, Notifications** sends you alerts by push or email, **Settings, Channels** sends them to Slack, Teams or a webhook. A new one tells you when a machine is
lost, a connection fails, a budget is reached, a backup or a delivery failed, and once more when it is over.

Work shows administrators what is down now, channels that reach nobody included. When something did not reach a code
host or the audit webhook, it links to **Failed deliveries**: each with its job and reason, to try again or to dismiss.

Use `GET /healthz` for liveness. `GET /readyz` needs PostgreSQL and a worker recovery pass in the last 30 seconds.
A process running a worker must also have passed locally.

Scrape `GET /metrics` on each process with `Authorization: Bearer <SHIFT_METRICS_TOKEN>`. Set a random token of at least
24 characters. Without it only direct loopback requests with no proxy configured work. Provider errors are per process.
The rest is shared across processes. [`prometheus-rules.yml`](../deploy/prometheus-rules.yml), beside `setup.sh`, has the alerts.

Settings shows the last check of each model and code host. Checks repeat every six hours, or every five minutes after a failure.

## Live workspaces

They open a running job's engine in the browser, with its files and a terminal, each on an address of its own. They
need a second domain that serves nothing else, such as `*.shift-jobs.example.net`, and a wildcard certificate for it. In
`.env`:

```sh
SHIFT_WORKSPACE_DOMAIN=shift-jobs.example.net
SHIFT_WORKSPACE_TLS=/etc/lictory-shift/tls   # holds fullchain.pem and privkey.pem
```

Then `sh setup.sh`. Without this, everything else works.

## How far one hub goes

One hub per database is what we support. We measured four processes on a shared 8-core server: with 50,000 past jobs,
200 machines and 300 people watching, they answered 95% of requests within 0.3 seconds. To measure your own hardware, run [`node scripts/scale.ts 300 45`](../scripts/scale.ts) from
`shift` against a disposable PostgreSQL server.
