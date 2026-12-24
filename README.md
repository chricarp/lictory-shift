<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lictory-shift-dark.svg">
  <img alt="Lictory Shift" src="docs/brand/lictory-shift-light.svg" width="280">
</picture>

## Agents write it. You merge what's proven.

Lictory Shift runs Claude Code, Codex, GitHub Copilot, OpenCode and other coding agents on machines you own, with your
model keys or your own model servers. You say what should change. An agent works on it in a container of its own, day or
night, and you get the change: its diff, its checks and a pull request to merge or send back.

<img alt="A finished job: what was asked, what the agent says, what was checked, and the change file by file" src="docs/brand/change.png" width="900">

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

[Install](docs/install.md) · [Your first change](docs/first-change.md) ·
[Operate](docs/operate.md) · [Companies' networks](docs/networks.md) ·
[Security](docs/security.md) · [Architecture](docs/architecture.md)

## Take part

Bugs and ideas go in [an issue](https://github.com/chricarp/lictory-shift/issues), vulnerabilities to us
[in private](.github/SECURITY.md). [CONTRIBUTING.md](CONTRIBUTING.md) says how to build and test it.

## Where it comes from

Lictory Shift stems from [T3 Code](https://github.com/pingdotgg/t3code), whose server and web client run inside each job
as the engine. Thank you to Theo, Julius, everyone at T3 Tools and all who contributed to it, for building it and for
giving it away as open source. Without it there would be no Shift.

Shift is an unofficial project. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

[MIT](LICENSE). The licenses of what Shift includes are in its [notices](docs/notices.md).
