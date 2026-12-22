# Shift from a terminal

Use Node 26 and Git. Set `hub` to your hub's HTTPS origin. Download the same build again after upgrading the hub.

```sh
curl -fsS "$hub/cli" -o lictory-shift
chmod +x lictory-shift
./lictory-shift --version
./lictory-shift login "$hub"
```

Open the printed address in a signed-in browser. Paste only the code from your own terminal. Put the executable on your PATH. Revoke the personal token in Settings → Tokens. In CI supply `SHIFT_URL` and a project-limited `SHIFT_TOKEN` with `jobs:write`. A service account cannot answer for a person.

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

Watch retries interruptions. JSON lines contain events followed by the job. Questions and exact answer commands go to stderr. Use the displayed request ID. Exit codes are 0 for success, 1 for failed work, 2 for cancellation, 3 with `--exit-on-request`, 4 for timeout in seconds, 5 for unavailable, 6 for refusal and 64 for usage. A timeout leaves the job running.

Starts and messages accept `--once` (HTTP `Idempotency-Key`, up to 200 characters). Keep the same input on retry. Changed input returns 409. Repeating a failed CLI start retries the job. For pages, pass the returned `next` to `--cursor`.

## A batch

Use one Markdown list item or JSON object per line, up to 100. Optional `after` waits for an earlier task number to complete. Each job has its own branch. The budget in USD includes calls in flight and can overshoot by one call. The worker cancels remaining jobs at the limit or end time.

```sh
printf '%s\n' '{"title":"Ledger","task":"Check rounding"}' '{"title":"Docs","task":"Document webhooks","after":1}' > tasks.jsonl
batch=$(lictory-shift batch tasks.jsonl -p PAY --budget 5 --until 2027-01-01T06:00:00Z)
lictory-shift watch "$batch" --timeout 180
lictory-shift collect "$batch" --json
lictory-shift retry "$batch"
printf '%s\n' '- Check ledger' '- Check docs' > tasks.md
batch=$(lictory-shift batch tasks.md -p PAY)
lictory-shift cancel "$batch"
```

Use a future end time. Retry visits failures only. Dependents stay held until the earlier job succeeds.

## Configure the factory

An owner selects configuration at login. Only an owner's personal token can carry `config:write`. It grants no merge decision. Review the file, including commands and Autopilot rules, before applying.

```sh
lictory-shift export > shift.yml
lictory-shift plan
lictory-shift apply
```

Edit the exported file between export and plan. Entries replace settings by agent name, project key, schedule title or trigger name. Omitted entries stay. Apply writes one entry at a time. Fix a refusal and run plan again. Use existing connection IDs. Agent references accept names or IDs. In project rules, `policy.intake.agents` maps approved issue labels to agents. Project secrets export as name and scope. Supply a new one's value through `SHIFT_SECRET_<NAME>`.

Replace the project's empty triggers list with this entry. Set `SHIFT_TRIGGER_CI` to a random secret of at least 32 characters before applying. Use a new variable name to rotate it, or set `enabled: false` to stop intake.

```yaml
triggers:
  - name: red-ci
    profileId: Claude Code
    template: Fix the failing test in this build.
    secretEnv: SHIFT_TRIGGER_CI
```

Set `target` to the URL printed by apply. Send one JSON object per event. The following examples represent red CI, Sentry, Jira and Linear. Give each integration its own template and secret. For a provider that signs requests, verify its signature in your relay before forwarding selected fields. Never forward credentials. Payloads are untrusted task data. Identical bodies deduplicate unless you supply distinct delivery keys.

```sh
for payload in '{"build":27,"failed":"ledger.test.ts"}' '{"event_id":"e42","exception":"TypeError"}' '{"issue":{"key":"PAY-13","summary":"Round totals"}}' '{"action":"create","data":{"identifier":"PAY-14"}}'; do
  curl -fsS "$target" -H "Authorization: Bearer $SHIFT_TRIGGER_CI" --json "$payload"
done
```

Open `/api` for the HTTP reference or `/openapi.json` for tools. MCP clients POST to `/mcp` with a bearer token. Use `list_projects`, `list_agents`, `start_job`, `list_jobs` with its cursor, `read_job`, `diff_job`, `message_job` and `cancel_job`. Reviews and merges stay with people.

## Notifications

In **Settings → Notifications**, enable push on each device or email to your sign-in address.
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
