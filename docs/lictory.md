# Run Lictory sessions on Shift

Lictory decides what is worked on and what becomes of it: it hands out sessions, opens the pull requests, reviews and merges. Shift runs the sessions on its machines, with its agents, budgets and environments. One organization in Shift connects to one or more organizations in Lictory.

Anyone who may start agents in that Lictory organization can run code on these machines and use the shared model connections, in the repositories you list and nowhere else.

## Connect

1. In Lictory, open Factory → Runners → Add runner → A Shift fleet, and enter the address of your Shift.
2. The link opens Shift's settings with the server and a one-use token filled in. Shift shows the organization and the repositories linked there. Remove what these machines should not work on, and connect. This needs the right to manage connections.
3. In Lictory, choose one of Shift's agents for an agent there, and start it.

Shift refuses a server too old to say whose the token is, and then registers nothing. Shift needs no address Lictory can reach: it only calls out.

**Agents.** An agent in Lictory points at exactly one of Shift's. Shift runs that one or none: if it was archived, sessions wait until someone chooses another. Its harness, model, time limit and permissions are Shift's. Shared agents are offered, someone's own subscription never is. Settings → Lictory shows what keeps each from starting now.

**Repositories.** `github.com/acme/web`, or `github.com/acme/*` for all of acme's. The list holds for every session. A repository named on it has its project at once, so you can set its environment and secrets before the first session; one that `*` lets in gets its project with its first session. These projects are private: owners and whoever connected see them, and maintainers add others under Access. Autonomy, merges, schedules and issue labels are Lictory's.

Remove a repository, and Lictory's work there stops, is saved and goes back to Lictory's queue. The project is then Shift's own.

If Shift already has a project of its own for a repository, Lictory's sessions wait until you hand it over: Shift offers that when you connect, and in Settings → Lictory. It must be idle. Its schedules, triggers, issue labels, automatic merges and own merge rules end for new work, and the dialog names them; changes that are open are still reviewed and merged in Shift.

**Git access.** Lictory sends a credential with the session, for any host it is connected to. Shift keeps it encrypted on the hub and renews it while the job runs. If Lictory has none, Shift uses its own code host connection, but only for a repository the list names; one that only `*` lets in waits. The machine gets a ticket for one repository and one branch, never the credential.

## Who merges

Lictory merges what its sessions make, by its own rules and those Shift's organization sets for every project. A project's own merge rules do not go along.

- **Required checks:** Lictory's Autopilot waits until each has passed on the commit, also after a person approved.
- **Protected paths:** Lictory cannot see whether a change touches one, so with any set, Autopilot merges only what a person approved.
- **Four eyes:** the approval has to come from somebody who neither opened the pull request nor started, messaged, answered or retried the agent.
- **A person who merges by hand** needs the approval too, but is not held by checks and paths. Set those on the code host as well if they must be.

## What an agent can do in Lictory

It works as Lictory's own agents do: it gets the session's instructions and has Lictory's tools, so it reads the item and its specification, keeps notes, asks people and gives a review's verdict. Its tools go through the hub with a key that dies with the attempt. The hub keeps Lictory's token and checks both leases at every call.

- The job, the usage report and the audit log name the person who asked in Lictory. The name allows nothing.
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

If Lictory cannot be reached, a job works on for up to 80 seconds after the last confirmed lease. Then its machine stops it, and it goes on from its last save when Lictory confirms the lease again. Shift tries again whatever answers instead of Lictory, a sign-in page included; only Lictory's own word that the runner was revoked ends the connection. Events wait in the job's log and are sent in order, each once.

## Disconnect

Disconnect in Settings → Lictory stops its running jobs, erases the credentials and ends the runner in Lictory. Its projects wait, so that nothing else starts work there meanwhile, and Lictory no longer keeps to Shift's rules. Reconnect takes a new token of the same organization. To have a project back, remove its repository from the list.

## API

`/api/v1/lictory/connections`: `GET`; `POST /check {url, token}` says whose the token is and what is linked there, without using it; `POST {url, token, repositories}`; `POST /:id/reconnect {token}`; `POST /:id/disconnect`; `PUT /:id/repositories {repositories}`; `POST /:id/projects {projectId}` hands a project over. Keep tokens out of logs and shell history.
