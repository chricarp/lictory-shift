# Run Lictory sessions on Shift

Use one organization runner per trusted Lictory organization. Anyone allowed to dispatch work there can run code on the mapped projects and use their shared model access. Restrict the runner to the intended agents in Lictory. Give the pool only the repositories and permissions it needs.

1. In Shift, add the projects, nodes and shared profiles. Use Assist for mapped projects. Choose a default profile for each project. Shift reports Claude Code, Codex and OpenCode to all v1 servers. After the first heartbeat, compatible servers also accept GitHub Copilot, Antigravity, Grok Build, Kiro, Pi and ACP agents. A requested model must match the profile exactly.
2. In Lictory, create a one-use **organization** runner token. As a Shift administrator with `manageConnections`, send the HTTPS origin, token and optional name to `POST /api/v1/lictory/connections` as JSON with fields `url`, `token` and `name`. Use a signed-in session. Keep tokens out of logs and shell history.
3. By default, the first assignment for a unique matching host and repository maps an organization-visible Assist project that existed at enrollment. Set `autoMap` to `false` at registration to require explicit mappings. For private, new or ambiguous projects, send `projectId` and `mapped: true` to `PUT /api/v1/lictory/connections/:id/mappings`. The project must match the workspace repository. Retry refused work in Lictory.
4. Check `GET /api/v1/lictory/connections` for the runner, granted organization, protocol, health, available harnesses, capacity and mappings. Pin the Lictory agent to that runner. Lictory owns assignments, pull requests, reviews and merges. Shift never opens these pull requests.

Use a Shift code host connection or a short-lived Lictory HTTPS git credential. Shift accepts brokered credentials valid for up to 24 hours, stores them encrypted for the session and refreshes them before expiry. The supervisor receives a temporary Git proxy ticket. The proxy checks both leases and keeps the host credential on the hub. Shift does not pass Lictory MCP credentials to the engine.

## Recovery

During an outage Shift keeps working within its last confirmed lease and replays its log on reconnect. After 80 seconds without confirmation, Shift fences execution. A lost node can resume from a checkpoint under the same Lictory assignment. A job that cannot start or resume for 90 seconds stops. Check the pool, budget and profile before retrying.

The first valid answer committed in Shift wins. Lictory closes the corresponding request when you answer in Shift. A conflicting answer appears as ignored in the log. The session links to the Shift job and records the pushed commit SHA. If the completion response is lost, Shift can repeat it safely.

Shift negotiates these features with each heartbeat. Older servers leave requests open until the session ends, so answer them in Lictory when possible. They show the pushed SHA in the completion summary and omit the job link.

`POST /api/v1/lictory/connections/:id/disconnect` stops active Shift work and erases credentials. Revoke the runner in Lictory too. Mappings stay in place to prevent a second scheduler taking over. Reconnect with a new token from the same organization at `POST /api/v1/lictory/connections/:id/reconnect` or unmap each project with `mapped: false`. If registration lost its response, revoke the unused runner and create a fresh token.
