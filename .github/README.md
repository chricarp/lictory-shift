<!-- GitHub shows this file instead of the engine's README.md at the root. -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../shift/docs/brand/lictory-shift-dark.svg">
  <img alt="Lictory Shift" src="../shift/docs/brand/lictory-shift-light.svg" width="280">
</picture>

## Agents write it. You merge what's proven.

Lictory Shift runs Claude Code, Codex, GitHub Copilot, OpenCode and other coding agents on machines you own, with your
model keys or your own model servers. You say what should change. An agent works on it in a container of its own, day or
night, and you get the change: its diff, its checks and a pull request to merge or send back.

<img alt="A finished job: what was asked, what the agent says, what was checked, and the change file by file" src="../shift/docs/brand/change.png" width="900">

## Try it

With Docker, on Linux or a Mac, and a model key:

```sh
curl -fsSL https://github.com/chricarp/lictory-shift/releases/latest/download/try.sh | sh
```

It opens on `localhost` with a machine and a small sample repository in place. `… | sh -s -- --remove` takes it away.

## What it is

- **Work comes in** from people, issues, schedules, the API and [Lictory](https://github.com/chricarp/lictory).
- **Agents are contained.** One container per job, no credentials of yours inside, and only the network you allow.
- **Work is not lost.** Shift saves it as it goes. When a machine, a provider or the hub stops, the job goes on from there.
- **You set the limits:** who may start what, what it may cost, and what has to pass before a merge.
- **It is yours.** One server, PostgreSQL and MIT-licensed code. Nothing is sent to us.

## What it is not

- **Not a code host, a CI or an editor.** Your repositories, checks and reviews stay where they are.
- **Not a service of ours.** You run it, and you pay your model provider directly.
- **Not a judge of code.** It shows what was proven. People decide, or a rule they set.

[Install](../shift/docs/install.md) · [Your first change](../shift/docs/first-change.md) ·
[Operate](../shift/docs/operate.md) · [Companies' networks](../shift/docs/networks.md) ·
[Security](../shift/docs/security.md) · [Architecture](../shift/docs/architecture.md)

## Where it comes from

> Lictory Shift is an unofficial fork based on the T3 Code source code. It is not affiliated with, endorsed by, or
> maintained by T3 Tools, Inc.

T3 Code runs inside each job as the engine. Our code is in [`shift/`](../shift); the rest is theirs, nearly unchanged.
MIT. The copyright notices of both projects are in [LICENSE](../LICENSE) and [shift/LICENSE](../shift/LICENSE).
