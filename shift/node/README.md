# Node

A node runs jobs. It takes them from the hub, gives each a T3 Code engine in a sandbox of its own, reports what
happens and pushes the result. It only calls out: the hub never needs to reach it.

## Start one

Needs Node 26, git and Docker or Podman.

1. In Shift, open **Fleet**, add a node and copy its token. It works once.
2. Build the image jobs run in: `node deploy/engine/build.ts lictory-shift-engine:dev`. The engine must be built first
   (`vp run --filter t3 build` at the root of the checkout).
3. Start the node in `shift/`:

```sh
SHIFT_URL=https://shift.example.com SHIFT_NODE_TOKEN=… \
SHIFT_NODE_IMAGE=lictory-shift-engine:dev node node/src/main.ts
```

Later starts need no token: the node's credential is in `~/.lictory-shift/node.json`.

All settings, with what they do, are in [`src/config.ts`](src/config.ts). The usual ones: `SHIFT_NODE_SLOTS` (jobs at
once), `SHIFT_NODE_MEMORY_MB` and `SHIFT_NODE_CPUS` (per job), `SHIFT_NODE_DIR`, `SHIFT_NODE_RUNTIME`.

As a service: stop it with `SIGTERM` and allow two minutes (`TimeoutStopSec=120`). It saves what runs and gives it
back, so another node goes on from there.

## What the agent can reach

`container` (default): a read-only container without capabilities, as an unprivileged user, with limits for memory,
CPU and processes, and a volume and a network of its own. Nothing of the machine is mounted.

`process`: plain processes of the node's user. An agent can read what that user can. Only for development and for
machines one team trusts.

In both, git credentials, the node's credential and the hub's stay with the supervisor. An agent has its attempt's
model gateway key, or its profile's own environment, and what `SHIFT_NODE_PASS_ENV` names. For cloud access prefer
short-lived identities.

What the sandbox does not do:

- **Outgoing network is open**, also to your internal network and to the cloud's metadata address. Set
  `SHIFT_NODE_NETWORK` to a network with a filter. Jobs on it can reach each other unless you create it with
  `--opt com.docker.network.bridge.enable_icc=false`.
- **Permission requests guide an honest agent, not a hostile one.** Engine and agent are the same user, so an agent
  could approve its own request. The limits are the sandbox and that only the supervisor can push.
- A container shares the machine's kernel. For work you do not trust at all, give the node a virtual machine.

## Tools for your repositories

Build an image on top and set `SHIFT_NODE_IMAGE`:

```dockerfile
FROM lictory-shift-engine:dev
USER root
RUN apt-get update && apt-get install -y --no-install-recommends openjdk-21-jdk-headless
USER shift
```

Claude Code, Codex, Copilot, OpenCode and Pi are in the image, each with a pinned version you can change or leave out:
`node deploy/engine/build.ts my-engine --build-arg CODEX= --build-arg KIRO=1`. Kiro and Antigravity are off by default.

## When something goes wrong

| What               | What happens                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| The hub is away    | Jobs go on. After 90 s without it the node stops them and publishes nothing: they may run elsewhere.  |
| The node is killed | Its sandboxes end by themselves. The jobs go on elsewhere from their last checkpoint.                 |
| The branch moved   | Nothing is overwritten. The job fails and says so; its work is in its checkpoint.                     |
| The disk fills up  | The node takes nothing below `SHIFT_NODE_MIN_DISK_MB`, and at half of it gives the youngest job back. |

Checkpoints are refs of the repository, `refs/lictory-shift/<job>/<generation>/<n>`. The hub removes them when the
work is over. Git LFS files and submodules stay as the pointers they are.

## Tests

`pnpm test` runs everything that needs no image. With one, also the sandbox and the real agents against a scripted
model: `SHIFT_E2E_IMAGE=lictory-shift-engine:dev pnpm vitest run node e2e`.
