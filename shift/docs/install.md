# Install

You need a **hub** (the console, the queue and the model gateway) and one or more **nodes** (the machines agents
work on). One Linux server can do both to begin with. In production keep them apart: a node runs code nobody has
reviewed yet.

|      | Needs                                                               |
| ---- | ------------------------------------------------------------------- |
| Hub  | Docker with Compose, 1 GB of memory, an address with HTTPS          |
| Node | Linux with systemd, Docker, git, curl, about 2 GB of memory per job |

## 1. The hub

Point a name such as `shift.example.com` at the server and open ports 80 and 443. Then:

```sh
git clone --depth 1 https://github.com/chricarp/lictory-shift
sh lictory-shift/shift/deploy/setup.sh https://shift.example.com --proxy
```

It writes `deploy/.env` with new keys, starts the hub, PostgreSQL and a proxy that gets its own certificate, and
prints a link. Open the link to create the first owner.

**Back up `deploy/.env` now.** It holds the key that decrypts stored credentials; a database backup is useless
without it.

- **Your own proxy:** leave out `--proxy` and send traffic to `127.0.0.1:4800`. It must stream answers without
  buffering, allow WebSocket upgrades and set `X-Forwarded-For`.
- **Just trying it:** `sh setup.sh http://localhost:4800`, on one machine.

## 2. The first job

The console lists the steps: connect a model, connect GitHub or GitLab, add a node, create a profile, create a
project, start a job.

- **Models.** Cloud providers by API key, or your own server that speaks the OpenAI or Anthropic protocol, such as vLLM
  or Ollama. Agents never see these keys. A person's own subscription serves only work that person starts.
- **Node.** The console shows the command to run on the machine. [More about nodes](../node/README.md), such as slots,
  network rules, rootless Docker and your own tools.

## Live workspaces

They open a running job's engine in the browser, with its files and a terminal, each on an address of its own. They
need a second domain that serves nothing else, such as `*.shift-jobs.example.net`, and a wildcard certificate for it.
In `deploy/.env`:

```sh
SHIFT_WORKSPACE_DOMAIN=shift-jobs.example.net
SHIFT_WORKSPACE_TLS=/etc/lictory-shift/tls   # holds fullchain.pem and privkey.pem
```

Run `setup.sh` again with the same address. Without this, everything else works.

## Update

```sh
cd lictory-shift && git pull
docker compose --project-directory shift/deploy pull
sh shift/deploy/setup.sh https://shift.example.com --proxy
```

Running jobs go on while the hub restarts. Nodes follow by themselves, one at a time. Take a backup first; the hub
migrates its database when it starts.

## Back up and restore

```sh
cd shift/deploy
docker compose exec -T postgres pg_dump -U shift -Fc shift > shift.dump
```

To restore, put the same `.env` in place, then:

```sh
docker compose up --detach --wait postgres
docker compose stop hub
docker compose exec -T postgres sh -c 'dropdb -U shift --if-exists shift && createdb -U shift shift'
docker compose exec -T postgres pg_restore -U shift -d shift --no-owner < shift.dump
docker compose up --detach --wait
```

Nothing else needs a backup: nodes keep only running work, whose checkpoints are in your repositories.

## Several hubs

Use your own PostgreSQL 17 and start the image with `SHIFT_ROLE=api` as often as you like and `SHIFT_ROLE=worker` at
least once, all with the same keys. Nodes then need the direct address of every `api` process in
`SHIFT_TUNNEL_HUBS`, for live workspaces only.

All settings are described in [`hub/src/config.ts`](../hub/src/config.ts) and
[`node/src/config.ts`](../node/src/config.ts).
