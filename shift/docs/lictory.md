# Run Lictory sessions on Shift

Lictory decides what is worked on and what becomes of it: it hands out sessions, opens the pull requests, reviews and merges. Shift runs the sessions on its machines, with its agents, budgets and environments. One organization in Shift connects to one or more organizations in Lictory.

Anyone who may start agents in that Lictory organization can run code on these machines and use the shared model connections. Limit the repositories if that is too much.

## Connect

1. In Lictory, open Factory → Runners → Add runner → A Shift fleet, and enter the address of your Shift.
2. The link opens Shift's settings with the server and a one-use token filled in. Check the server, choose which repositories Lictory may send work for, and connect. This needs the right to manage connections.
3. Back in Lictory, start the test session there. It works without a repository and changes nothing.

Lictory must know fleets; Shift refuses an older server. Shift needs no address Lictory can reach: it only calls out.

Settings → Lictory shows the agents Lictory can choose and what keeps each from starting now. Shared agents are offered, someone's own subscription never is.

**Repositories.** `github.com/acme/web`, or `github.com/acme/*` for all of an owner's. The first session in an allowed repository creates its project. Set its environment, secrets, agent and limits there as for any project. Autonomy, merge rules, schedules, issue labels and members are Lictory's, so Shift does not show them. Hand an existing project over under Projects Lictory runs, or give it back; both need the project to be idle.

**Git access.** Lictory sends a credential with the session, for any host it is connected to. Shift keeps it encrypted on the hub and renews it while the job runs. If Lictory has none, Shift uses its own code host connection. The machine gets a ticket for one repository and one branch, never the credential.

## What an agent can do in Lictory

It works as Lictory's own agents do: it gets the session's instructions and has Lictory's tools, so it reads the item and its specification, keeps notes, asks people and gives a review's verdict. Its tools go through the hub with a key that dies with the attempt. The hub keeps Lictory's token and checks both leases at every call.

- A question or a request to allow something appears in Lictory, and is answered there. Shift shows it, says who answered and links to the session.
- While it waits for a person the job gives its machine free. The answer continues it.
- Lictory's tools never ask a person first, because Lictory checks each call. With an agent that asks before it runs commands, this holds for Claude Code.
- A review session reads. It cannot push, and neither can a session without a repository.

## When work cannot start or go on

"Not now" is never a failure. Shift tells Lictory what it can start, and Lictory shows the reason on every session that waits: a budget, a pause, a limit, no machine, a provider that is down, a repository Shift does not take.

A job that has begun and loses its machine or its model:

| What is in the way                                                                                                                          | What happens                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Something that passes: a provider, a rate limit, the code host, a full machine, a project's limit, a budget with room again within the hour | It keeps the claim for as long as that takes. Lictory shows the session on hold, with the reason, and its time limit stands still. |
| No machine for five minutes                                                                                                                 | The claim goes back with the reason.                                                                                               |
| Paused, stopped, a problem someone has to correct, or a budget that opens later than in an hour                                             | The claim goes back at once with the reason.                                                                                       |

A job that has not begun goes back after 20 seconds in any case, so that another runner can take it.

What a job saved stays. When Lictory hands the session out again, or someone retries it there, Shift goes on in the same job from there.

If Lictory cannot be reached, a job works on for up to 80 seconds after the last confirmed lease. Then its machine stops it, and it goes on from its last save when Lictory confirms the lease again. Events wait in the job's log and are sent in order, each once.

## Disconnect

Disconnect in Settings → Lictory stops its running jobs and erases the credentials. Revoke the runner in Lictory too. Projects stay with Lictory until you connect again or give them back, so that nothing else starts work there meanwhile. Reconnect takes a new token of the same organization.

## API

`/api/v1/lictory/connections`: `GET`; `POST {url, token, name, repositories}`; `POST /:id/reconnect {token}`; `POST /:id/disconnect`; `PUT /:id/repositories {repositories}` with a list, or `null` for all; `PUT /:id/projects {projectId, managed}`. Keep tokens out of logs and shell history.
