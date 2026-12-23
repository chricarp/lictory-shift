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

Use `--timeout` and `--exit-on-request` with `watch` or `start --watch`. An unsupported flag stops the command before any write. Exit codes are 0 for success, 1 for failed work, 2 for cancellation, 3 with `--exit-on-request`, 4 for timeout in seconds, 5 for unavailable, 6 for refusal and 64 for usage. A timeout leaves the job running.

Use `lictory-shift watch PAY-1 --until ready --timeout 3600` to wait through publication, checks and repairs. Read `change.readiness` alongside `change.headSha` in the HTTP response, JSON result or MCP `read_job`. Watch continues for `waiting` and `repairing`. It exits 0 for `ready`, 3 for `needs_person` with a reason, or 6 for `unsupported` (for example, no host). Failed and canceled work still exits 1 and 2. Readiness follows project policy. It never approves or merges.

Starts and messages accept `--once` (HTTP `Idempotency-Key`, up to 200 characters). Keep the same input on retry. Changed input returns 409. Repeating a failed CLI start retries the job. For pages, pass the returned `next` to `--cursor`.

## Queue several jobs

Give each task a stable key. Rerun the loop after an interruption. Each start returns its own job and branch. Project and organization budgets still apply.

```sh
for area in ledger webhooks; do
  lictory-shift start "Check $area" "Review the $area tests" -p PAY --once "build-27-$area" --json || exit
done
```

## Start jobs automatically

For a project with a code host, enable issue starts in its rules and select the issue label. The project’s agent runs unless another label maps to a different shared agent. A failed required check or a reviewer's feedback on a Shift pull request goes back to the same job.

In **Rules → Automatic starts**, turn on default branch repairs to watch GitHub Actions or GitLab pipelines. Each failing workflow starts one job with the commit, run link and available failed checks. More failures join the same incident until a newer passing run stops the job. A finished change stays available for review. The switch is off by default. Choose a shared project agent first.

Schedules, triggers and issue labels run independently. Turn off starts from issues to keep your labels for later. Repairs are on by default for up to three rounds. Set the limit to zero through the API or turn off repairs in Rules. Send more instructions with `say` whether the job is running or finished. Use **Run next** on a queued job to move it ahead of ordinary work.

In **Rules → Who merges?**, choose a person, a second person who never started or steered the job, or Shift. The organization’s minimum always applies. Shift needs a required check and all required evidence for the current commit. Protected paths still need a person’s approval.

A project runs on any admitted machine allowed by its pool, with the right coding tool and access to the project. Pools allow all projects by default. List the choices with `lictory-shift agents -p PAY` and `lictory-shift machines` (requires `machines:read`).

For independent events, create a trigger in the project. Set a task and choose a shared agent. Save the secret as `SHIFT_TRIGGER_CI` and the address as `target`. Turn the trigger off to pause it or delete it to revoke its address. Send one JSON object per event. The following examples represent Sentry, Jira and Linear. Give each integration its own template and secret. For a provider that signs requests, verify its signature in your relay before forwarding selected fields. Never forward credentials. Payloads are untrusted task data. Identical bodies deduplicate unless you supply distinct delivery keys.

```sh
for payload in '{"event_id":"e42","exception":"TypeError"}' '{"issue":{"key":"PAY-13","summary":"Round totals"}}' '{"action":"create","data":{"identifier":"PAY-14"}}'; do
  curl -fsS "$target" -H "Authorization: Bearer $SHIFT_TRIGGER_CI" --json "$payload"
done
```

Open `/api` for the HTTP reference or `/openapi.json` for tools. MCP clients POST to `/mcp` with a bearer token. Use `list_projects`, `list_agents`, `start_job`, `list_jobs` with its cursor, `read_job`, `diff_job`, `message_job` and `cancel_job`. Use `read_job` to check `change.state`, `change.review` and the evidence for the head commit. A finished job can have a pushed branch waiting for review. MCP cannot approve or merge.

## Notifications

In **Settings → Notifications**, enable push on each device or email to your sign-in address. Slack, Teams and webhooks for everyone are in **Settings → Channels**.
On iPhone, use Safari’s **Add to Home Screen**, then open Shift from there. Push requires HTTPS
and access to the browser’s push service. To enable email, set `SHIFT_SMTP_URL` (for example
`smtps://relay.example.com:465`) and `SHIFT_SMTP_FROM` on the hub and workers. Keep relay
credentials in the deployment secrets.

Administrators can add a Slack or Teams incoming webhook or a signed JSON webhook. Choose one
project or all projects the person setting it up can read. A channel follows that person’s access.
Removing the person removes the channel. Test it with **Send a test**. Quiet hours defer alerts
until the end of the interval. The daily report skips days without activity. Links take you to Shift
to read and answer questions or inspect commands.

For a signed webhook, verify `X-Shift-Signature` against `sha256=` followed by the lowercase
hex HMAC-SHA256 of the raw request body under the signing secret. Compare in constant time.
Deduplicate by `Idempotency-Key`, also sent as `id`. Return a 2xx response. A lost response
can result in a retry. The body includes `kind`, `title`, `link` and `items`. Each item has a
`name` and `link`. Job items carry `projectId` and `jobId`, plus `requestId` for questions
or permissions and `cause` for grouped failures. See [event kinds](../contracts/src/notifications.ts)
and allow for `test` and `report`.
