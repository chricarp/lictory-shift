# Contributing

Thank you for helping. For anything larger than a fix, open an issue first, so nobody builds what will not be merged.
Report a vulnerability [in private](.github/SECURITY.md), never in an issue.

What we build is in [`shift/`](shift). The rest is the engine, which we take over from
[its own project](README.md#built-on-t3-code) and keep nearly unchanged. An improvement to the engine helps more people there.

## Set up

You need Linux or a Mac, Node 26, pnpm 12, git and Docker.

```sh
cd shift
pnpm install
pnpm db:up       # a disposable PostgreSQL on 127.0.0.1:5544
pnpm typecheck && pnpm lint && pnpm test
```

Tests that run a real engine need it built, at the root of the repository:

```sh
pnpm install
node_modules/.bin/vp run --filter t3 build
```

Those that also need [the engine's image](shift/node/README.md#tests) are skipped without it, and CI runs them.

[Architecture](shift/docs/architecture.md) says how the parts fit together. [shift/AGENTS.md](shift/AGENTS.md) has the
rules the code keeps, for people and coding agents alike. To work on the engine, see its
[development runbook](docs/operations/00_development.md#first-checkout).

## Pull requests

- One change each, with a title like `fix(shift): keep a job whose setup was slow`.
- Say what was wrong and how you know that it is right now.
- Test behavior where it can break. Synthetic data only: no real names, hosts, tokens or logs.
- You are responsible for what you send, whoever or whatever wrote it.

What you contribute is under the [MIT License](LICENSE) of this project.
