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

- **A subscription is readable by its job.** The sign-in of an agent, such as a personal Claude plan, goes into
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

An API key is made for software that works alone. A subscription is one person's, and its vendor says what for. Read on
2026-12-23:

- **Claude.** `claude setup-token` prints a token for a year, which Anthropic
  [offers for scripts and CI](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token). But
  [plan limits assume “ordinary, individual usage”](https://code.claude.com/docs/en/legal-and-compliance), products must
  not “collect, store, or intermediate” such tokens, and the
  [consumer terms](https://www.anthropic.com/legal/consumer-terms) forbid automated access without an API key unless
  Anthropic permits it. For unattended work, use an API key. If you want to use a plan, ask Anthropic first.
- **Codex.** OpenAI [recommends API keys](https://developers.openai.com/codex/auth) for programmatic work, and has access
  tokens for trusted automation of ChatGPT workspaces.

A sign-in that belongs to one person serves only jobs that person starts: no schedules, no issues, no colleagues.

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
bundled into T3 Code's server and pages. What Shift's own console, CLI and node bundle is in no list yet.

## Report a vulnerability

Privately, through [a security advisory of this repository](https://github.com/chricarp/lictory-shift/security/advisories/new),
not in an issue. Test only on a Shift of your own.
