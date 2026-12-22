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
on the code host. The next attempt starts from the newest, with everything people said so far.

**The agent never holds a credential that outlives it.** Model calls go through the hub's gateway with a
key that dies with the attempt. Git credentials are short-lived, for one repository, and stay with the
supervisor, which fetches from the agent's folder and pushes from its own mirror.

**Evidence, not claims.** An agent that says it is done moved the _job_ to `completed`. The _change_
advances only by what the code host reports about the exact head commit. `domain/gates.ts` is the one
place that says whether a change may merge, for people and Autopilot alike.

**One authority per job.** `shift` or `lictory`, recorded when it is created. For a Lictory job, Lictory owns the
claim, the pull request, reviews, merges and Done; Shift runs it and reports.

**People's subscriptions stay theirs.** A `person` credential serves only work its owner starts.
Schedules, issues and shared work need `workload` or `private` ones.

## Hub

`domain/` holds the rules and takes a `Hub` and a `Principal`; `routes/` only validates and calls it.
`worker/` runs effects from the outbox, recovery and periodic work; several may run. `live/bus.ts` is
PostgreSQL `NOTIFY`: long polls and the `/api/v1/live` stream wake on it, and carry ids, never data.
