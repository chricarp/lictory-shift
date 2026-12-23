# Operate

Run all of this in the folder with `setup.sh`.

## Change something

`sh setup.sh` applies whatever changed and can run at any time. It keeps the keys and says what it changes.

- **Another address:** `sh setup.sh https://work.example.com`. Then run the install command again on each machine, and
  give the new address to your code hosts' webhooks and your identity provider.
- **The proxy:** `--proxy` and `--no-proxy` are remembered.
- **Settings:** edit `.env`; all of it reaches the hub. What each does is in [`hub/src/config.ts`](../hub/src/config.ts). Your own changes to the
  containers go into `compose.override.yaml`, which updates leave alone.

## Back up

```sh
sh backup.sh
```

One file under `backups/` has the database and the settings. Copy it to another machine. For every night:
`0 3 * * * sh /opt/lictory-shift/backup.sh`.

It does not hold the keys. Keep `SHIFT_ENCRYPTION_KEY` and `SHIFT_SECRET` from `.env` somewhere else, once: without them
no backup restores. `--with-keys` puts them in; then keep the file like a password.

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

It gets the latest release, or the one you name, checks it, saves everything, and starts the new version. The checksum is
always checked; with `cosign` or `gh` installed, also that our release workflow built it. If that does not come
up, it puts the old one back with its data. Running jobs go on meanwhile. Machines follow by themselves, one at a time.

Without access to GitHub: `sh update.sh ./lictory-shift.tar.gz`, with `SHA256SUMS` and `attestation.json` next to it.

## Look inside

```sh
docker compose ps
docker compose logs --follow hub
```

Use `GET /healthz` for liveness. `GET /readyz` needs PostgreSQL and a worker recovery pass in the last 30 seconds.
A process running a worker must also have passed locally. Check failed deliveries under Machines and retry after fixing the host.

Scrape `GET /metrics` on each process with `Authorization: Bearer <SHIFT_METRICS_TOKEN>`. Set a random token of at least
24 characters. Without it only direct loopback requests with no proxy configured work. Provider errors are per process.
Queue age, job counts, machines, budgets, delivery failures and database size are shared across processes.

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

Share the keys and a PostgreSQL 17 database across processes. Use direct or session-pooled connections for LISTEN.
Run at least one `SHIFT_ROLE=worker`, and send browser and machine traffic to `SHIFT_ROLE=api`. An `all` process does
both. To isolate model traffic, route `/gateway/*` to `SHIFT_ROLE=gateway`. Stream responses without buffering.
Only live workspaces need the direct address of each API process in `SHIFT_TUNNEL_HUBS`.

See [measured response times](install.md#hub-capacity).
