# Security

## What we assume

The agent and everything it reads (the repository, issues, web pages, model output) may be hostile. People
in one organization must not reach another's data. An administrator is trusted with their organization;
whoever controls a node's machine is trusted with the work that runs there.

## What holds it

| Risk                               | Answer                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| An agent steals provider keys      | It gets a gateway key for its own attempt, which dies with it.                                    |
| An agent pushes elsewhere          | It has no git credential. The supervisor pushes one branch, from its own mirror.                  |
| An agent attacks the machine       | One container per attempt: no root, no capabilities, read-only system, limits, no network.        |
| An agent attacks the network       | Its only way out is a proxy that refuses private, loopback and metadata addresses.                |
| Text talks an agent into something | Text authorizes nothing. Permissions, merges and settings need a person or a policy a person set. |
| A lost machine comes back          | Its lease is over. Every write names a lease token and is refused.                                |
| A merge of something unproven      | Evidence counts only for the exact head commit, which the merge names.                            |
| A stolen database                  | Credentials are encrypted with a key that is not in it. Tokens are stored as hashes.              |

## What does not

- `process` isolation is for development and for machines one team trusts: an agent there can read what the
  node's user can read.
- Agents reach the internet unless the node or the project names the hosts. A hostile repository can send out
  what the agent may read, which is that repository.
- Nodes run the code their hub supplies, and access to a machine's Docker is root there. Whoever controls the
  hub controls its nodes. Rootless Docker limits that to one user; `SHIFT_NODE_UPDATES=false` stops updates.
- Shift does not judge code. Reviews and required checks do.

Report a vulnerability privately through GitHub's security advisories, not in an issue.
