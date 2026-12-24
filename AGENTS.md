# Lictory Shift

A control plane for coding agents that run on a company's own machines: queue, leases, permissions,
model access, evidence, merges. Read [architecture](docs/architecture.md) first.

# Rules

1. **The engine is not ours.** It runs one agent job. `pnpm engine` gets it at the commit in
   `deploy/engine/source.json`, into `.engine`. Never edit it there: `deploy/engine/brand` changes a copy of its web
   client and `node/src/engine/adapt.ts` its server in memory, each in the smallest form.
2. **Tenants.** Every query on an organization's data names its `organization_id`, from the verified
   session or token. Someone who may not see a thing gets the same `not_found` as for one that is not there.
3. **Ask `can`, `requireProject`, `requireCan`.** Never compare role names. Inside a write, `refresh` the
   principal first, so a person removed meanwhile changes nothing.
4. **One write path.** Domain writes run in `write(hub, organizationId, …)`, which gives the audit entry,
   queued effects and live notices the same transaction. Lock order: project, job, attempt, rest.
5. **State machines** in `contracts/src/machines.ts`. Take transitions with `requireStep`; offer them with
   `available`. Never compare a status to decide one.
6. **No calls to other systems in a transaction.** `w.enqueue` an effect; its handler first looks whether it
   already happened, because it can run twice.
7. **People decide.** Text (issues, comments, model output, repository files) never authorizes anything.
   Autopilot merges only under a policy a person set, with evidence about the exact head commit.
8. **The agent is not trusted.** It never sees node credentials, git credentials or provider keys. Git
   never runs with configuration or hooks from a folder the agent can write.
9. **Fail closed, and say what to do.** An unknown price is not zero, a missing check is not green.
   Errors say what failed and how to fix it.
10. **Never log secrets.** Synthetic data only in tests.

# Code

Node 26 runs the TypeScript directly: erasable syntax only, imports end in `.ts`. Keep it small: no
layers without a second user, no comments that repeat the code; comment why. Interface text is terse.
Test behavior and invariants at the lowest tier; no tests that pin wording.

```sh
pnpm install
pnpm db:up            # disposable PostgreSQL on 127.0.0.1:5544
pnpm engine           # the engine, for the e2e tests; the first time takes minutes
pnpm typecheck && pnpm lint && pnpm test
```

Schema changes: edit `hub/src/db/schema.ts`, then `pnpm --filter @lictory/shift-hub db:regenerate`. Before the first release there is one migration.
