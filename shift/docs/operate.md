# Operate

Run all of this in the folder with `setup.sh`, `/opt/lictory-shift`, as whoever ran it.

## Change something

`sh setup.sh` applies whatever changed and can run at any time. It keeps the keys and says what it changes.

- **Another address:** `sh setup.sh https://work.example.com`. Then run the install command again on each machine, and
  give the new address to your code hosts' webhooks and your identity provider.
- **The proxy:** `--proxy` and `--no-proxy` are remembered.
- **Settings:** edit `.env`. These scripts use the bundled PostgreSQL and reject `SHIFT_DATABASE_URL`. What each does is in [`hub/src/config.ts`](../hub/src/config.ts). Your own changes to the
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
up, or you stop it halfway, it puts the old one back with its data. After a power cut, run it again. Running jobs go on meanwhile. In each pool one idle machine goes first. Once it is back, the other idle ones follow together, then busy ones one at a time. Offline machines catch up when they return.

An older version does not start on the database of a newer one. To go back, restore the backup the update made.

Without access to GitHub: `sh update.sh ./lictory-shift.tar.gz`, with `SHA256SUMS` and `attestation.json` next to it.
`cosign` and `gh` ask Sigstore for its keys. If this server cannot reach it either, check the file where you downloaded it,
[as for a first installation](install.md#on-a-server), and add `--unverified` here.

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

## Several hubs

The scripts here set up, back up and update one hub with its own PostgreSQL. They do not support more hubs on one database.

With 50,000 past jobs, 200 machines and 300 people watching, four processes on a shared 8-core server answered 95% of
requests within 0.3 seconds. To measure your own hardware, run [`node scripts/scale.ts 300 45`](../scripts/scale.ts) from
`shift` against a disposable PostgreSQL server.
