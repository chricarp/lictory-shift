# Machines

The program on a machine is called the node. It runs jobs. It takes them from the hub, gives each a T3 Code engine in a sandbox of its own, reports what
happens and pushes the result. It only calls out: the hub never needs to reach it.

## Add a machine

It needs Linux with systemd, Docker, git and curl. In Shift, open **Machines**, choose **Add machine**, copy the command
and run it on the machine:

```sh
curl -fsSL https://shift.example.com/install.sh | sudo sh -s -- <token>
```

The token works once, for an hour. To keep it out of the shell's history and the process list, leave out
`-s -- <token>`: then the installer asks for it. For scripts there is `… | sudo sh -s -- --token-file <file>`.

It installs exactly the hub's version of the node, checked by its checksum, takes Node itself from the engine image,
makes the user `lictory-shift` and the service `lictory-shift-node`, and says whether the node joined. Run it again to
repair or update. `--uninstall` gives running jobs back first, then removes everything but Docker and the image, also
the coding agents and what a killed node left in Docker.
`--help` lists the options.

Join each machine by itself. A copy of one that has joined is the same node to the hub, and the two take each other's
jobs away: before you make an image of a machine, uninstall the node.

Settings are in `/etc/lictory-shift-node/node.env`; restart the service after a change. [`src/config.ts`](src/config.ts)
says what each does. The usual ones: `SHIFT_NODE_SLOTS` (jobs at once), `SHIFT_NODE_MEMORY_MB` and `SHIFT_NODE_CPUS`
(per job), `SHIFT_NODE_EGRESS`. [How many jobs a machine takes](../docs/install.md#how-many-jobs-at-once) and
[proxies and certificates of a company](../docs/networks.md) have pages of their own.

**Access to Docker is root.** The node's user may use the machine's Docker, and whoever can do that can become root on
the machine. Agents cannot: they never see Docker. But treat the node, and the hub that supplies its code, as root
there, and keep nothing else on that machine. Or set up
[rootless Docker](https://docs.docker.com/engine/security/rootless/) for an unprivileged user and install with
`--rootless-user <user>`: then the node has that user's rights and no more.

### Updates

When the hub gets a newer version, nodes follow: one idle node in each pool, then the other idle ones together, then busy ones one at a time. A node takes no new work, waits up to
`SHIFT_NODE_UPDATE_WAIT_MINUTES` for its jobs, gives back what still runs, and starts the hub's version. If that does
not come up in three starts, the old one returns. A node that failed or stays away stops the update of its pool until
someone looks. `SHIFT_NODE_UPDATES=false`, or `--no-updates`, turns it off for a machine.

An update takes a new default engine image along, and removes the one that only versions before the last needed. An
image of your own stays as it is: rebuild it yourself.

### Without the installer

In a checkout, with Node 26: build the engine (`vp run --filter t3 build` at the root), then its image
(`node deploy/engine/build.ts lictory-shift-engine:dev`), and start the node in `shift/`:

```sh
SHIFT_URL=https://shift.example.com SHIFT_NODE_TOKEN=… \
SHIFT_NODE_IMAGE=lictory-shift-engine:dev node node/src/main.ts
```

Later starts need no token: the node's credential is in `~/.lictory-shift/node.json`. Stop it with `SIGTERM` and allow
two minutes. It saves what runs and gives it back, so another node goes on from there. Podman works here too
(`SHIFT_NODE_RUNTIME=podman`).

### What stays on the machine

`~/.lictory-shift/mirrors` holds a copy of each repository and, beside it, what the project's setup command downloaded
on its base branch. Each job gets a copy of both, so the next one starts in seconds. Both can be deleted at any time; the
node does so itself, the longest unused first, when the disk fills up. `~/.lictory-shift/kept` holds for 14 days what
neither the code host nor the hub has: git bundles, Git LFS files and archives of files Git could not save. Beyond 2 GB
the oldest go earlier, never those of a job that has not ended. The log of the job names them.

## What the agent can reach

`container` (default): a read-only container without capabilities, as an unprivileged user, with limits for memory,
CPU and processes, and a volume of its own. Nothing of the machine is mounted.

`process`: plain processes of the node's user, for developing Shift. An agent can read what that user can, its network
is not filtered, and projects have no services and no image of their own.

In both, git credentials, the node's credential and the hub's stay with the supervisor. An agent has its attempt's
model gateway key, or its profile's own environment, and what `SHIFT_NODE_PASS_ENV` names. For cloud access prefer
short-lived identities.

### Network

A container has no network. Its only way out is an HTTP proxy in the supervisor, which also looks names up.
`SHIFT_NODE_EGRESS` sets what it lets through:

| Mode               | Jobs reach                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------- |
| `public` (default) | The internet. Not your private networks, this machine or the cloud's metadata.            |
| `allowlist`        | Only the hosts in `SHIFT_NODE_EGRESS_ALLOW`. Without any: the common package registries.  |
| `open`             | Everything the machine reaches, metadata included, unfiltered. Not a hub on its loopback. |

- The hub, and with it the model gateway and the repository, is always reachable. A harness that signs in by itself
  instead of using the gateway needs its provider's host on the list.
- A host on a private network, such as your own registry, must be named in full in `SHIFT_NODE_EGRESS_ALLOW`, also with
  `public`. A wildcard does not open one. Loopback, link-local and metadata addresses stay closed even then.
- The model gateway keeps to the same hosts, so a provider cannot fetch, search or run something for a job that may not.
  [What it lets through](../docs/security.md#what-the-model-gateway-lets-through).
- A project's policy can narrow this with `allowedHosts`, never widen it. A node with `process` isolation refuses such
  a project, because it cannot hold it to that.
- Images that projects and services name come only from these hosts too, once any are named. `docker.io` is Docker Hub.
- What was refused is in the job's log, each host once.
- Only HTTP, HTTPS and what can use an HTTP proxy get out. Git over SSH and databases on the internet do not. npm, pnpm,
  Yarn, pip, uv, cargo, Go, git, curl, Node, Java and Maven find the proxy by themselves; other tools may need its
  address, `HTTPS_PROXY`. Maven has it in `~/.m2/settings.xml`: keep it when your setup writes that file.
- With `HTTPS_PROXY` in the node's settings (`HTTP_PROXY` too for a hub or repository on plain HTTP), that proxy looks names up again, and for names this machine cannot look up it alone decides
  what is private. With `open`, jobs see its address, password included.
- An allowed host is a way out for data. Name few.

### What the sandbox does not do

- **Permission requests guide an honest agent, not a hostile one.** Engine and agent are the same user, so an agent
  could approve its own request. The limits are the sandbox and that only the supervisor can push.
- A container shares the machine's kernel. For work you do not trust at all, give the node a virtual machine, or install
  gVisor or Kata and name it: `SHIFT_NODE_OCI_RUNTIME=runsc`. We do not test with them.

## Tools for your repositories

A project can [name an image of its own](../docs/environment.md). For all projects of a machine, build one on top of
Shift's and set `SHIFT_NODE_IMAGE`:

```dockerfile
FROM lictory-shift-engine:dev
USER root
RUN apt-get update && apt-get install -y --no-install-recommends openjdk-21-jdk-headless
USER shift
```

The last line matters: a node does not start with an image whose user is root.

The image is 400 MB to download and 1.5 GB on disk. Claude Code, Codex, Copilot, OpenCode and Pi are not in it. The
machine installs them [in the versions the hub names](../docs/operate.md#coding-agents), each into a Docker volume that
jobs can only read, also jobs with an image of their own. What an install script does, it does in a container with a
job's limits. A new machine has its first agent after about twenty seconds.

## When something goes wrong

| What                   | What happens                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| The hub is away        | Jobs go on. After 90 s without it the node stops them and publishes nothing: they may run elsewhere.            |
| The node is killed     | Its sandboxes end by themselves. The jobs go on elsewhere from their last checkpoint.                           |
| The branch moved       | Nothing is overwritten. The job fails and says so; its work is in its checkpoint.                               |
| The disk fills up      | The node takes nothing below `SHIFT_NODE_MIN_DISK_MB`, and at half of it gives back the job that uses the most. |
| Sandboxes do not start | The node gives the job back and waits, longer each time up to five minutes, before it takes another.            |
| Time is up             | The agent stops and its work is saved, for which the job has two more minutes.                                  |

Checkpoints are refs of the repository, `refs/lictory-shift/<job>/<generation>/<n>`. The hub removes them when the
work is over. A file Git cannot read or filter does not stop them: the job's log names it, and the job ends as failed.

## Large files and submodules

Git LFS files are fetched before the agent starts, and those it adds are sent before its commits are pushed, both with
the repository's own credential, which the agent never sees. Locks are not supported.

Submodules are fetched when they are public and have an `https` address. Others stay empty: the repository's
credential may not be good for them, and an agent-writable file must not choose where it goes.
Shift saves the parent repository only. A job that ends with edits to a submodule's own files, or with a commit only that
submodule has, fails and names it. New files there may come from builds and tests, so the log names them and the machine
keeps a copy. What setup changes there does not count.

Whatever stays a pointer or empty is named in the job's log.

## Tests

`pnpm test` runs everything that needs no image. With one, also the sandbox and the real agents against a scripted
model: `SHIFT_E2E_IMAGE=lictory-shift-engine:dev pnpm vitest run node e2e`.
