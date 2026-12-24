# Security

## What we assume

The agent and everything it reads (the repository, issues, web pages, model output) may be hostile. People in one
organization must not reach another's data. An administrator is trusted with their organization. Whoever controls a
machine is trusted with the code of every job that runs there.

## What holds it

| Risk                               | Answer                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| An agent takes a model key         | It gets a key of the gateway for its own attempt, which dies with it. [Subscriptions differ](#what-does-not). |
| An agent pushes a secret           | The machine looks for the job's secrets in every new commit and pushes none that has one.                     |
| An agent pushes elsewhere          | It has no git credential. The machine pushes one branch, from its own mirror.                                 |
| An agent attacks the machine       | One container per attempt: no root, no capabilities, read-only system, limits.                                |
| An agent attacks the network       | Its only way out is a proxy that refuses private, loopback and metadata addresses.                            |
| A model provider fetches for it    | [The gateway holds its requests to the same hosts](#what-the-model-gateway-lets-through).                     |
| Text talks an agent into something | Text authorizes nothing. Permissions, merges and settings need a person, or a policy a person set.            |
| Code goes to the wrong model       | A project uses only the model connections allowed for it, and personal ones only where that is allowed.       |
| Somebody adds a machine for code   | A machine gets only code that whoever let it in may read.                                                     |
| A lost machine comes back          | Its lease is over. Every write names a lease token and is refused.                                            |
| A merge of something unproven      | Evidence counts only for the exact head commit, which the merge names.                                        |
| A stolen database                  | Credentials are encrypted with a key that is not in it. Tokens are stored as hashes.                          |
| Somebody left the company          | [Sign-in, tokens and schedules end](sign-in.md#when-somebody-leaves).                                         |

## What does not

- **A subscription is readable by its job.** The login of a plan, or the token of a coding agent, goes into
  the job as it is, because only that agent can use it. A hostile repository can take it. Use API keys for code you do
  not trust, and turn off personal connections under **Settings, Rules**. [What its vendor allows](#subscriptions).
- **A project's secrets for the agent are readable by its jobs** too. Give them only what a test needs. Those for
  [setup only](environment.md#secrets) meet no code but that of the project's base branch, and what it installs. When Shift
  merges by itself, a person has to approve changes to what setup may run: `.devcontainer`, package manifests, lockfiles
  and the files the setup command names, but not those that these call. Lictory's Autopilot does not know this rule.
- **Shift finds a secret by its value**, as it is and in base64, URL and JSON form, in files setup leaves and in work
  before it is pushed. It cannot see one in an archive, in a commit setup made, encrypted or otherwise changed.
- **Transcripts, instructions and diffs are not encrypted by Shift.** Whoever reads the database or a backup reads them,
  and some of the code with them. Encrypt the disks of the hub, of PostgreSQL and of the backups, and keep them for a
  shorter time under **Settings, Rules**. Credentials, files given to jobs and saved conversations are encrypted.
- **“Asks before commands” guides an honest agent.** A hostile one can approve its own request. What holds it is its
  container, its network and that only the machine can push.
- **Your CI runs the agent's branch.** A push can change the workflow and the tests before anybody has read them. Keep
  secrets of value out of workflows that run on every branch, and require approval for deployments. Protected paths
  stop the merge, not the run.
- **Containers share the machine's kernel.** A hole in the kernel is a way out. Use machines that hold nothing else, and
  separate pools for projects that must not meet. Shift brings no gVisor or Kata, but runs jobs and their services under
  the runtime you name: `SHIFT_NODE_OCI_RUNTIME=runsc` in `node.env`. We have not tried either. If a service cannot
  be reached there, the job fails and says so.
- **Jobs have no identity of their own at a cloud.** There is no workload identity to exchange for its credentials.
- **Agents reach the internet** unless the machine, the project or the organization names the hosts. Until then a hostile
  repository can send out what the agent may read.
- **Whoever controls the hub controls its machines.** They run the code the hub supplies, and access to Docker is root
  there. Rootless Docker limits that to one user. `SHIFT_NODE_UPDATES=false` stops updates.
- `process` isolation is for developing Shift: an agent there can read what the machine's user can read.
- Shift does not judge code. Reviews and required checks do.

## Subscriptions

A Claude, ChatGPT or Copilot plan is connected without a secret. Each machine signs in to it by itself, with the
vendor's own unmodified program.

**Signing in.** Under **Machines, Agents**, or from the connection, choose a machine and press **Sign in**. The program
runs there in a container that has nothing of a job, and the dialog is a terminal to it. It ends after 15 minutes. What
it prints and what you type passes through the hub, which does not store, log or read it. To keep it off the hub, sign
in on the machine: `sudo lictory-shift-node sign-in "Claude plan"`. Only the owner of a plan can sign in; for a plan of
the company, whoever manages connections.

**Where the login is.** In a file on that machine, `sign-ins/` in the folder of its service, which only that user can
read. The hub knows whether it works, as whom and until when. A backup of the hub has no login in it.

**What a job can read.** The login, while it runs. A hostile repository can take it. When the job ends, the machine
takes back only the tokens the program renewed, only in the shape it writes and only for the same account. Nothing else
a job leaves there reaches the next one. One job at a time has a sign-in on a machine; the next waits, or runs where
another machine is signed in.

**How long.** The machine asks the program after each sign-in and job and every six hours, without using a model. A week
before a login ends, and when it ended, its owner hears of it.

**Signing out** ends it on one machine or on all, as does removing the connection or the machine, or somebody leaving.
A machine that is offline does it when it is back. Two things remain:

- A job that runs keeps its copy until it ends.
- Copilot's program has no way to sign out without a person. Shift deletes the login; to end it at GitHub too, revoke
  it in your GitHub account under **Settings, Applications**.

If a machine dies during a job, what the program renewed since the last save is lost with it, and somebody may have to
sign in again.

### What each vendor allows

Read on 2026-12-24. This is not legal advice, and terms change: read them yourself, and ask the vendor when in doubt.

- **Claude.** [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) lets each person sign in with their own
  account to the unmodified program, also where a product runs it for them. Products must not “collect, store, or
  intermediate” its credentials, and plan limits assume “ordinary, individual usage”. So a Claude plan is always one
  person's. For unattended work use an API key.
- **ChatGPT.** [OpenAI](https://learn.chatgpt.com/docs/auth/ci-cd-auth) says one login per machine or per line of jobs
  that follow each other, never the same for jobs at once. That is how Shift uses it. For automation it
  [recommends API keys](https://developers.openai.com/codex/auth), and has access tokens for Business and Enterprise.
- **Copilot.** [GitHub](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features)
  gives it to a personal account, so such a plan is always one person's.

A plan that belongs to one person serves only jobs that person starts: no schedules, no issues, no colleagues.

What a vendor makes for automation is entered once instead, and the hub keeps it encrypted for every machine: a Codex
access token, a fine-grained Copilot token, an OpenCode key. Its jobs can read it too.

## What the model gateway lets through

A model provider can fetch, search and run code by itself, which would lead around the hosts a job may reach. So:

- Images and documents are sent with the request, never as an address for somebody else to fetch.
- Where the machine, the project or the organization names the hosts, only what an agent's own work needs passes: no web
  search, no code execution, no MCP servers of the provider.
- Providers are asked not to store OpenAI requests. What else they keep is between you and them.

What was refused is in the job's log, with the rule.

## Who may let in a machine

An **administrator's** machine gets every project that is not private. An **owner's** gets private projects too. To take
a machine out at once, quarantine it.

## Rules for every project

Owners and administrators set them under **Settings, Rules**: approval, approval by somebody else, required
checks, protected paths, hosts, model connections. A project can only be stricter. A change counts for the next merge
and the next attempt; an agent that runs already keeps the hosts it started with.

Lictory merges its own jobs. [What of these rules holds there](lictory.md#who-merges).

## Audit log

It records who did what to what, with the name at that time: sign-ins and failed ones, second factors, refusals, reading
transcripts and diffs, exports, and every change of settings and work.

The page leaves out who opened a transcript or a change until you turn on **Reads**. **Export** holds what the page shows,
the webhook sends everything.

Each entry carries a hash over itself and the one before. This finds an entry that was changed or removed:

```sh
docker compose exec hub node hub/src/admin.ts verify-audit
```

Somebody who can write to the database can also compute the whole chain anew. So keep the newest hash elsewhere, or
send the log to a system of your own with **Webhook** on its page: in order, signed, and tried again until it is taken.
Before the webhook goes to another address or away, the receiver so far gets every entry left and one that says so. When it
does not take them, an administrator can go on anyway, and the log says how many it missed. The page shows what waits and
why.

Auditors need no administrator's role: under **Settings, People**, choose **Let them read the audit log** for a viewer. Keep new projects
private if they should not read those either.

## How long things are kept

- **Transcripts, instructions, diffs, single model calls:** 180 days after the end of a job, or what you set under
  **Settings, Rules**. The job, its result, its evidence and its cost stay.
- **The audit log** stays.
- **A project** can be deleted once it is archived, with everything in it.
- **A person who left** can be erased under **Settings, People**. What they did stays and says “Former member”.

Backups keep what they had. The nightly one deletes all but the newest 14; do the same with your copies.

## Change the encryption key

1. In `.env`, move the value of `SHIFT_ENCRYPTION_KEY` to `SHIFT_ENCRYPTION_KEY_OLD` and put a new one in its place:
   `openssl rand -hex 32`.
2. Restart every hub: `docker compose up -d`. Both keys work now.
3. `docker compose exec hub node hub/src/admin.ts rotate-key`
   It fails and says so as long as anything still needs the old key.
4. Remove `SHIFT_ENCRYPTION_KEY_OLD` and restart again. Older backups still need the old key.

Leave `SHIFT_SECRET` as it is. A new one signs everybody out and makes every second factor useless.

## Keys from files

Any setting of the hub can come from a file: `SHIFT_ENCRYPTION_KEY_FILE=/run/keys/encryption` instead of
`SHIFT_ENCRYPTION_KEY`. Mount the file into the hub in `compose.override.yaml`, readable for its user, 1000.

## What a release is made of

Both images carry a list of their contents and how they were built, and a release has `SHA256SUMS`,
`attestation.json` and both lists as SPDX files. The installation names the images by digest, so checking its archive
checks everything. [Installing](install.md#on-a-server) and `update.sh` do that. With `cosign`:

```sh
cosign verify-blob-attestation --new-bundle-format --bundle attestation.json --type slsaprovenance1 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/chricarp/lictory-shift/.github/workflows/shift-release.yml@refs/tags/shift-v' \
  lictory-shift.tar.gz
```

Every day we look up the published images in the known advisories. For the image jobs run in, that includes what is
bundled into the engine's server and pages. What Shift's own console, CLI and node bundle is in no list yet.

## Report a vulnerability

Privately, through [a security advisory of this repository](https://github.com/chricarp/lictory-shift/security/advisories/new),
not in an issue. Test only on a Shift of your own.
