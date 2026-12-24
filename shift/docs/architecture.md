# Architecture

```text
people, CI, Lictory ──▶ hub ◀── outbound only ── node (one per machine)
                         │                          ├─ engine: T3 Code, one per attempt, sandboxed
   PostgreSQL ◀──────────┤                          │    └─ harness: Claude Code, Codex, Copilot, …
   code host, models ◀───┘                          └─ git mirror and credentials, outside the sandbox
```

| Folder       | Holds                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------- |
| `contracts/` | State machines, roles and capabilities, API and node protocol schemas. No I/O.              |
| `hub/`       | API, worker, model gateway, live stream. Stateless processes over PostgreSQL.               |
| `node/`      | The supervisor on each machine: claims jobs, runs engines, checkpoints, publishes branches. |
| `console/`   | The web interface.                                                                          |
| `cli/`       | `lictory-shift`.                                                                            |
| `e2e/`       | The whole system with a scripted agent and a fake code host.                                |
| `deploy/`    | Images, Compose, systemd.                                                                   |

## Decisions

**The engine is disposable.** Whoever can use a T3 Code server can use everything in it. So each
attempt gets its own, with its own home, settings, model key and sandbox, and permissions per job are
real. Shift drives it only through what it offers everyone: its CLI, HTTP and MCP tools.

**The queue is PostgreSQL.** A node claims with `FOR UPDATE SKIP LOCKED` and holds the attempt by a
90-second lease it renews every 15. Each claim raises the job's generation and issues a new lease token;
every write names it, so a node that lost its lease can change nothing. Execution is at least once;
effects are deduplicated by key.

**Work survives its machine.** The node pushes checkpoints to `refs/lictory-shift/<job>/<generation>/<n>`
on the code host after the first edits, after an approved command ends, and every three minutes
(`SHIFT_NODE_CHECKPOINT_SECONDS`). If only the container dies, the node reopens its volume offline for
a final checkpoint. If the node dies, its next start opens what its jobs left, saves it and only then gives them
back. If the machine is gone for longer than the lease, edits since the last checkpoint are not in the job: they go to
a file in the node's `kept` folder when it returns. The next attempt gets recent command results from the hub's log so it can check before repeating them.
A number is never used twice, so an answer that got lost stops nothing. The next attempt starts from
the newest checkpoint, checked by its commit. If it is gone, the job says so. While the host takes
no checkpoints, they go to the hub as a git bundle (`job_work`).

**The agent's work is what differs from setup.** The node notes the files right before and right after the setup
command. Those that are still as setup left them are never saved or published, whatever folder they are in, even when
the agent commits them. If the agent commits a path changed by setup, Shift folds those commits into one filtered commit.
On a resume setup runs on the saved work, because that says what it needs; when it fails there,
it runs on the base branch and the work goes back on top. With setup-only secrets, and for a review, it never runs on
the work: only the project's base branch is there until setup and all it started have ended.

**Finished work waits for the host, not the other way round.** Each attempt notes its `publication`. A host that is
away has the job wait and publish later, without the agent, a model or a budget. If the host refuses the push, or none is connected,
the whole change stays in the hub, where a person downloads the patch (`GET /jobs/:id/patch`, for `git am`) or publishes again. Such work, and a change the
agent took back, cannot merge. The diff people read is the hub's own (`job_change`), so it needs no code host.

**Failed means the work failed.** Every attempt that ends early names its cause (`contracts/src/causes.ts`).
What passes, such as a provider, a rate limit, a budget, a code host, a machine or the hub itself, puts the
job back in the queue and never counts against it. Only losses nobody can explain do, three in a row
without a new checkpoint. A model connection or code host that keeps failing is left alone
(`domain/breaker.ts`): one job tries it now and then, and its first success lets all others go on.

**Waiting for a person costs nothing.** The time limit runs only while the agent works. After five minutes
the job is saved and parked: its place is free, its question stays open, and the answer starts an attempt on
any machine. `domain/recovery.ts` decides how a job goes on after its attempt.

**A hub that is away stops nobody.** Nodes hold their agents still and go on with the same attempts when
nobody else has them. After its own outage the hub gives nodes one lease before it calls any of them lost.

**The agent never holds a credential that outlives it.** Model calls go through the hub's gateway with a
key that dies with the attempt. Git credentials are short-lived, for one repository, and stay with the
supervisor, which fetches from the agent's folder and pushes from its own mirror.

**Evidence, not claims.** An agent that says it is done moved the _job_ to `completed`. The _change_
advances only by what the code host reports about the exact head commit. `domain/gates.ts` is the one
place that says whether a change may merge, for people and Autopilot alike.

**One authority per job.** `shift` or `lictory`, recorded when it is created. For a Lictory job, Lictory owns the
claim, the pull request, reviews, merges and Done, and is the one place to answer and steer it; Shift
runs it and reports. `lictory/` is that side of the hub. A worker holds both leases while it goes round, long polls tell it when, and
`waits.ts` decides when a job that cannot go on gives Lictory's claim back.

**People's subscriptions stay theirs.** A `person` credential serves only work its owner starts.
Schedules, issues and shared work need `workload` or `private` ones. The login of a plan never reaches the hub: each
machine signs in with the vendor's program (`node/src/sign-ins.ts`) and lends the file to one job at a time. The hub
carries the terminal without looking and keeps the state (`domain/machine-sign-ins.ts`).

## Hub

`domain/` holds the rules and takes a `Hub` and a `Principal`; `routes/` only validates and calls it.
`worker/` runs effects from the outbox, recovery and periodic work; several may run. `live/bus.ts` is
PostgreSQL `NOTIFY`: long polls and the `/api/v1/live` stream wake on it, and carry ids, never data.
