# Install

## Try it

On a machine with Docker, Docker Desktop on a Mac included:

```sh
curl -fsSL https://github.com/chricarp/lictory-shift/releases/latest/download/try.sh | sh
```

It starts everything in containers and prints a link. Create the first account, give it a model key and let an agent
repair a small sample repository, whose tests fail. Approve and merge its change, and they pass again.
[Your first change](first-change.md) shows what you see.

A trial is for trying: the container that runs the agents controls this machine's Docker, which on Linux is as good as
root. The agents never see Docker. The console answers only on this machine.

## On a server

You need a **hub** (the console, the queue and the model gateway) and one or more **machines**, where agents work. One
server can be both to begin with. In production keep them apart: a machine runs code nobody has reviewed yet.

|         | Needs                                                             | Memory | Free disk |
| ------- | ----------------------------------------------------------------- | ------ | --------- |
| Hub     | Linux with systemd, Docker Compose, curl, HTTPS, `gh` or `cosign` | 1 GB   | 5 GB      |
| Machine | Linux with systemd, Docker, git, curl                             | 4 GB   | 20 GB     |

On a machine the image jobs run in takes 1.5 GB of the disk, and the five coding agents 1.7 GB, twice that while it keeps
the version before. It starts nothing with less than 5 GB free. Turn off agents you do not use under **Machines, Agents**.

Point a name such as `shift.example.com` at the server and open ports 80 and 443. Then:

```sh
from=https://github.com/chricarp/lictory-shift/releases/latest/download
curl -fsSL --fail-early --remote-name-all "$from/lictory-shift.tar.gz" "$from/attestation.json" &&
  gh attestation verify lictory-shift.tar.gz --bundle attestation.json --repo chricarp/lictory-shift \
    --signer-workflow chricarp/lictory-shift/.github/workflows/shift-release.yml &&
  sudo tar xzf lictory-shift.tar.gz -C /opt &&
  cd /opt/lictory-shift &&
  sudo sh setup.sh https://shift.example.com --proxy
```

`gh` needs no account for this, but version 2.67 or newer: older ones can say yes without having checked. Ubuntu
24.04 has an older one, so take it from [cli.github.com](https://cli.github.com). It confirms that our release workflow built the file; if it does not, nothing is installed.
[With `cosign` instead](security.md#what-a-release-is-made-of).

`/opt/lictory-shift` stays the folder of the hub. The script writes `.env` with new keys there, starts the hub, PostgreSQL and a proxy that gets its own certificate, and prints a link
for the first owner. It schedules a nightly backup at 03:00. [Copy backups off the server](operate.md#back-up).

**Save `SHIFT_ENCRYPTION_KEY` and `SHIFT_SECRET` from `.env` now**, away from this server. Backups need them and leave them
out.

- **Your own PostgreSQL**, managed or not: [name it in `.env` first](operate.md#your-own-postgresql).
- **Your own proxy:** leave out `--proxy` and send traffic to `127.0.0.1:4800`. It must stream answers without
  buffering, allow WebSocket upgrades and set `X-Forwarded-For`.
- **Only for your team, from anywhere, without a public address:** `sudo sh setup.sh --tailscale`
  [puts Shift on your tailnet](networks.md#a-private-network-with-tailscale).
- **A private network without HTTPS:** `sh setup.sh http://192.168.1.20:4800`. Whoever is on that network can read
  passwords, and code hosts cannot call back, so Shift asks them instead.

The console then lists four steps, in any order. A step is done when the other side has answered.

1. **Connect a model.** A key, [a server of your own](networks.md#model-servers-of-your-own) or
   [a subscription](security.md#subscriptions). It makes an agent too.
2. **Choose a repository.** Connect GitHub or GitLab, or name a public repository by its address. Shift asks it for its
   default branch. If [Lictory](lictory.md) sends the work, connect that instead: it brings its repositories.
3. **Add a machine.** The console shows the command to run on it. [More about machines](../node/README.md).
4. **Start the first job.**

## How many jobs at once

A machine keeps 1 GB for itself. Each job wants 4 GB of memory and two cores.

| Memory | Cores | Jobs at once |
| ------ | ----- | ------------ |
| 4 GB   | 2     | 1            |
| 8 GB   | 4     | 1            |
| 16 GB  | 8     | 3            |
| 32 GB  | 16    | 7            |
| 64 GB  | 32    | 15           |

`SHIFT_NODE_SLOTS` in `/etc/lictory-shift-node/node.env` changes the number. The jobs then share the memory: a job never gets
more than its part, nor more than 8 GB. `SHIFT_NODE_MEMORY_MB` sets the limit of one job by hand.

Next: [operate it](operate.md), [companies' networks](networks.md), [company sign-in](sign-in.md),
[security](security.md).
