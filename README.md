<picture>
  <source media="(prefers-color-scheme: dark)" srcset="shift/docs/brand/lictory-shift-dark.svg">
  <img alt="Lictory Shift" src="shift/docs/brand/lictory-shift-light.svg" width="280">
</picture>

## Agents write it. You merge what's proven.

Lictory Shift runs Claude Code, Codex, GitHub Copilot, OpenCode and other coding agents on machines you own, with your
model keys or your own model servers. You say what should change. An agent works on it in a container of its own, day or
night, and you get the change: its diff, its checks and a pull request to merge or send back.

<img alt="A finished job: what was asked, what the agent says, what was checked, and the change file by file" src="shift/docs/brand/change.png" width="900">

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
- **Your team reaches it from anywhere,** phones included, over [your own Tailscale network](shift/docs/networks.md#a-private-network-with-tailscale).
  No hosted relay, no account with us.

## What it is not

- **Not a code host, a CI or an editor.** Your repositories, checks and reviews stay where they are.
- **Not a service of ours.** You run it, and you pay your model provider directly.
- **Not a judge of code.** It shows what was proven. People decide, or a rule they set.

[Install](shift/docs/install.md) · [Your first change](shift/docs/first-change.md) ·
[Operate](shift/docs/operate.md) · [Companies' networks](shift/docs/networks.md) ·
[Security](shift/docs/security.md) · [Architecture](shift/docs/architecture.md)

## Take part

Bugs and ideas go in [an issue](https://github.com/chricarp/lictory-shift/issues), vulnerabilities to us
[in private](.github/SECURITY.md). [CONTRIBUTING.md](CONTRIBUTING.md) says how to build and test it.

## Built on T3 Code

Lictory Shift relies heavily on the work and the code of [T3 Code](https://github.com/pingdotgg/t3code). Most of the
code in this repository is theirs: it is the engine that runs the agents inside every job. What we added, the control
plane around it, is in [`shift/`](shift). Thank you to Theo, Julius, the team at T3 Tools and everyone who contributed to
T3 Code, for building it and for sharing it as open source. Without it there would be no Shift.

Shift is an unofficial fork. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc., whose names and
logos stay theirs.

Both are under the [MIT License](LICENSE). The licenses of other included software are in the [notices](shift/docs/notices.md).
