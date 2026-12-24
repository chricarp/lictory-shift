# Contributing

Thank you for helping. For anything larger than a fix, open an issue first, so nobody builds what will not be merged.
Report a vulnerability [in private](.github/SECURITY.md), never in an issue.

## Set up

You need Linux or a Mac, Node 26, pnpm 12, git and Docker.

```sh
pnpm install
pnpm db:up       # a disposable PostgreSQL on 127.0.0.1:5544
pnpm typecheck && pnpm lint && pnpm test
```

Tests that run a real engine need it built: `pnpm engine`. The first time that takes minutes and about 4 GB of disk. Those
that also need [the engine's image](node/README.md#tests) are skipped without it, and CI runs them.

[Architecture](docs/architecture.md) says how the parts fit together. [AGENTS.md](AGENTS.md) has the rules the code
keeps, for people and coding agents alike.

## Pull requests

- One change each, with a title like `fix(node): keep a job whose setup was slow`.
- Say what was wrong and how you know that it is right now.
- Test behavior where it can break. Synthetic data only: no real names, hosts, tokens or logs.
- You are responsible for what you send, whoever or whatever wrote it.

What you contribute is under the [MIT License](LICENSE) of this project.
