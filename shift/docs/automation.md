# Shift from a terminal

Use Node 26 and Git. Set `hub` to your hub's HTTPS origin. Download the same build again after upgrading the hub.

```sh
curl -fsS "$hub/cli" -o lictory-shift
chmod +x lictory-shift
./lictory-shift --version
./lictory-shift login "$hub"
```

Open the printed address in a signed-in browser. Paste only the code from your own terminal. Put the executable on your PATH. Revoke the personal token in Settings → Access tokens. In CI supply `SHIFT_URL` and a project-limited `SHIFT_TOKEN` with `jobs:write`. A service account cannot answer for a person.

## One job

Run inside the clone with a matching `origin`, or specify `-p PAY` or `SHIFT_PROJECT`. Only `-` reads stdin. Send up to 50,000 characters, without NULs.

```sh
printf 'Document webhooks\n' | lictory-shift start "Document webhooks" - --once build-27 --watch --json --timeout 150
lictory-shift diff PAY-1
lictory-shift checkout PAY-1
printf '\nSee the delivery log.\n' >> README.md
git add README.md
git commit -m "Clarify delivery"
lictory-shift handoff PAY-1 "Check my edits"
lictory-shift report --since 2026-12-01
```

Substitute the returned name. Checkout creates a local branch from the published change. Handoff pushes a fast-forward from that branch and sends the completed job back to the agent.

With `--json`, start prints a `receipt` with the job’s `name` and `jobId` before watching. Watch retries interruptions. Every JSON line carries `type` and `jobId`. Read log entries from `event` records, open questions and permissions from `request` records, and the final job from `result`. The same `requestId` works with `lictory-shift answer JOB REQUEST_ID ANSWER`. A service can use `attention --json` to find `needs_person` items. Only people can answer them.

Use `--timeout` and `--exit-on-request` with `watch` or `start --watch`. An unsupported flag stops the command before any write. Exit codes are 0 for success, 1 for failed work, 2 for cancellation, 3 with `--exit-on-request`, 4 for timeout in seconds, 5 for unavailable, 6 for refusal, 7 for nothing to do and 64 for usage. A timeout leaves the job running.

Use `lictory-shift watch PAY-1 --until ready --timeout 3600` to wait through publication, checks and repairs. Read `change.readiness` alongside `change.headSha` in the HTTP response, JSON result or MCP `read_job`. Watch continues for `waiting` and `repairing`. It exits 0 for `ready`, 3 for `needs_person` with a reason, or 6 for `unsupported` (for example, no host). Failed and canceled work still exits 1 and 2. Readiness follows project policy. It never approves or merges.

Starts and messages accept `--once` (HTTP `Idempotency-Key`, up to 200 characters). Changed input returns 409. Replaying a start returns the job even after failure. Use `retry JOB` to rerun it. `report --since DATE -p PAY` (`GET /jobs?since=`) lists every visible job that changed state or merged since then. `attention` stays personal. `usage --since DATE --by project` (`GET /usage`) reads the spend, of everyone with the scope `usage:read`. For pages use `next` as `--cursor` (`before` over HTTP).

## Queue several jobs

Service tokens share keys within a project, so a new token replays what the old one started. Prefix keys by service. Personal keys stay separate. Rerun interrupted loops safely.

```sh
for area in ledger webhooks; do
  lictory-shift start "Check $area" "Review the $area tests" -p PAY --once "ci/build-27-$area" --json || exit
done
```

## Repair a pull request

Give Shift an open pull or merge request of the project’s own repository. The agent works on its branch until the checks pass on the exact head commit, or says why it cannot.

```sh
lictory-shift start --pull 123 -p PAY
```

The same field is `pull` in `POST /jobs` and in MCP `start_job`. In **New job → Options**, enter the number beside the base branch. Without a task the agent repairs failing checks, conflicts and requested changes. With nothing to repair no job starts: `start` exits 7, and the API answers 409 with the kind `nothing_to_do`. The message says whether checks still run, or only checks fail that the project does not require.

**With a label.** Turn on **Repair labeled pull requests** in **Automation** and name the label. It counts when a person with write access sets it, and nobody without write access edited the title or description afterwards. Shift answers once on a pull request whose label does not count. A bot’s label starts nothing: in a workflow run `start --pull` with a service token.

Use the job name it prints with `lictory-shift watch PAY-1 --until ready` to wait for checks and repairs. A new failure sends the agent back to the same job, and so does `start --pull` or setting the label again. If the branch moves while the agent works, Shift starts again from the new tip. The limit of repairs counts anew once the checks pass or people push, up to 10 repairs a day for each pull request. To limit what all of them cost together, set a budget for the project. Removing the label stops new automatic repairs on labelled jobs.

**What reviewers write.** The agent goes back when a reviewer requests changes, with all comments of that review, or when a comment mentions `@shift`. Anything else people discuss stays theirs. On GitLab too, the reviewer’s **Request changes** decides, not an open thread. If the project there merges only with all threads resolved, people resolve them.

The pull request stays with its authors. Shift only adds commits, never force-pushes, and never closes, renames or merges it by itself. The job follows a new base branch and stops when the request is merged or closed. Progress is in one comment, with the files the agent changed. When a person is needed, a new comment replaces it, so its people are notified. Shift refuses pull requests from forks.

Without a webhook Shift asks every two minutes with one list per 50 pull requests, and looks closely only at what changed. For 60 idle pull requests that is under 800 requests an hour to the host. While checks run, only a new failure and their end count as a change. A [webhook](networks.md) shortens the wait.

## Start jobs automatically

Without a code host, issue starts, repairs and agent reviews stay inactive. Check `hostProblem` and `effectivePolicy` after saving. Select issue labels in Automation. Each can have its own agent.

### When the default branch breaks

A new project offers **When main breaks, have a fix ready**, switched on. Later it is in **Automation**. It needs a code host with GitHub Actions or GitLab pipelines and a shared project agent.

1. Shift runs what failed once more, once per commit. A person's rerun counts too. A host also runs the jobs that waited for the failed one, so Shift leaves a run alone when its workflow has an `environment` or speaks of deploying, publishing or releasing, when it cannot read the workflow, when a person started the run, and when a newer commit is running. The repair then starts without a rerun. What a script or another workflow deploys Shift cannot see: turn off **First run what failed once more** there.
2. If it passes, no agent starts. **Automation** and the audit log name the flaky jobs and tests.
3. If it fails again, one job starts with both results. Failures in later commits join it until a run passes, which stops the job. If the same failure returns while its change is still open, no second job starts. Shift starts at most 5 such jobs a day in a project, then alerts.
4. The agent ends with a verdict: fixed, with the check that passes now, **Flaky** or **Not ours**. The last two change nothing and complete the job. A fix waits for review like any change. Work and the alerts name the branch while it still fails after one of these, or after a repair without a result.

A failure of the host starts no agent: on GitHub `startup_failure` and `timed_out`, on GitLab reasons such as `runner_system_failure` or `stuck_or_timeout_failure`. Shift shows it, and alerts if it is still broken after the rerun. A canceled run is only shown, with an alert after an hour.

The rerun needs **Actions: write** on GitHub. An app connected with read access has to be granted it there. On GitLab the token's owner has to be allowed to merge into the default branch. Without it the repair starts at once and says so. Shift cannot run external CI that only reports a status again.

**Try it on the last red run** starts a repair of the newest failed run at once, also when the branch has passed since. The same is `POST /projects/:id/repair`.

### Other starts

Create a schedule with an `Idempotency-Key` to replay it safely. Turn off starts from issues to keep your labels for later. Repairs are on by default for up to three rounds. Set the limit to zero through the API or turn off repairs in Automation. Send more instructions with `say` whether the job is running or finished. Use **Run next** on a queued job to move it ahead of ordinary work.

In **Rules → Who merges?**, choose a person, a second person who never started or steered the job, or Shift. The organization’s minimum applies to every merge in Shift. On a pull request people made, its author, its committers and whoever set the label cannot be the second person. If Shift cannot identify them by linked account or commit email, it cannot verify one. Work that Lictory gave is merged in Lictory, [by these rules](lictory.md#who-merges). Shift needs a required check and all required evidence for the current commit. Protected paths still need a person’s approval.

A project runs on any admitted machine allowed by its pool, with the right coding tool and access to the project. Pools allow all projects by default. List the choices with `lictory-shift agents -p PAY` and `lictory-shift machines` (requires `machines:read`).
A service account with `machines:write` can run `lictory-shift machines drain <id>` and `lictory-shift machines resume <id>`
or request a single-use join token with `POST /api/v1/pools/:id/enrollments`. This applies across the organization.
New machines cannot take private projects. Only a person can lift a quarantine.

For independent events, create a trigger in the project. Set a task and choose a shared agent. Save the secret as `SHIFT_TRIGGER_CI` and the address as `target`. Turn the trigger off to pause it or delete it to revoke its address. Send one JSON object per event. Use separate templates and secrets. For a provider that signs requests, verify its signature in your relay before forwarding selected fields. Never forward credentials. Payloads are untrusted task data. Identical bodies deduplicate unless you supply distinct delivery keys.

```sh
for payload in '{"event_id":"e42","exception":"TypeError"}' '{"issue":{"key":"PAY-13","summary":"Round totals"}}' '{"action":"create","data":{"identifier":"PAY-14"}}'; do
  curl -fsS "$target" -H "Authorization: Bearer $SHIFT_TRIGGER_CI" --json "$payload"
done
```

See `/api` or `/openapi.json`. MCP clients POST to `/mcp` with a bearer token. `jobs:read` offers `list_projects`, `list_jobs`, `read_job` and `diff_job`. Inspect head evidence with `read_job`. MCP cannot approve or merge.

## Notifications

In **Settings → Notifications**, enable push on each device or email to your sign-in address. Slack, Teams and webhooks for everyone are in **Settings → Channels**.
On iPhone, use Safari’s **Add to Home Screen**, then open Shift from there. Push requires HTTPS
and access to the browser’s push service. To enable email, set `SHIFT_SMTP_URL` (for example
`smtps://relay.example.com:465`) and `SHIFT_SMTP_FROM` on the hub and workers. Keep relay
credentials in the deployment secrets.

Administrators can add a Slack or Teams incoming webhook or a signed JSON webhook. Choose one
project or all non-private projects. Channels stay with the organization. Test it with **Send a test**. Quiet hours defer alerts
until the end of the interval. The daily report skips days without activity. Links take you to Shift
to read and answer questions or inspect commands.

For a signed webhook, verify `X-Shift-Signature` against `sha256=` followed by the lowercase
hex HMAC-SHA256 of the raw request body under the signing secret. Compare in constant time.
Deduplicate by `Idempotency-Key`, also sent as `id`. Return a 2xx response. A lost response
can result in a retry. The body includes `kind`, `title`, `link` and `items`. Each item has a
`name` and `link`. Job items carry `projectId` and `jobId`, plus `requestId` for questions
or permissions and `cause` for grouped failures. See [event kinds](../contracts/src/notifications.ts)
and allow for `test` and `report`.

What lasts until somebody ends it, such as a lost machine, carries `incident` with a `key` and a `state`. A later notice
with the same `key` and `state: "resolved"` says that it is over, so an on-call tool can close what it opened.
