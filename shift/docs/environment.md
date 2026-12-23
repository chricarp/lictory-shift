# What a job finds around its repository

Each project has an environment of its own. All of it needs machines with containers.

## Image

A job runs in the first of these:

1. the image named in the project's environment;
2. the image that `.devcontainer/devcontainer.json` names on the base branch. Only `image` counts: a dev container that
   is built from a file has none until you build, push and name it. If it cannot be used, the log says why and the job
   runs in Shift's image;
3. Shift's image: Debian with Git, Node, pnpm, Yarn, Python, uv, a C compiler and the usual command line tools.

An image of your own needs no preparation. Shift puts its agents beside it in `/opt/shift` and changes nothing else.
It needs glibc 2.35 or newer (Debian 12, Ubuntu 22.04; Alpine does not work) and `git`, `tar`, `gzip` and `timeout`. In
the job its system is read-only and its user is Shift's, so install tools in the image or below the home folder.

The machine pulls the image with its own Docker sign-in, so a private registry needs `docker login` as the user of the
node. Whoever can change the base branch can choose the image.

## Services

PostgreSQL, MySQL, Redis, or any image with a port. A service starts with the job, answers before setup begins, is reached
on `127.0.0.1` by that job alone, and is gone with it. The setup command and the agent find these variables, with the port and login
you gave the service:

| Service    | Variables                                                                       |
| ---------- | ------------------------------------------------------------------------------- |
| PostgreSQL | `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, database `postgres` |
| MySQL      | `MYSQL_URL`, `MYSQL_HOST`, `MYSQL_PWD`, user `root`, database `app`             |
| Redis      | `REDIS_URL`                                                                     |

Each gets up to 1 GB of memory on top of the job's own.

## Secrets

A secret is a variable. It is stored encrypted, never shown again, and hidden in logs.

- **Setup only** (default) gives the variable to the setup command. Shift ends processes it finds with that
  variable and leaves it out of the agent's environment. Setup and the agent share files. Use environment
  substitution for registry tokens and remove any temporary credentials before setup ends.
- **Setup and agent**: the agent and everything it runs can read it, and send it wherever the job may connect. Use a key
  that can do little, and name the [hosts](../node/README.md#network) the job may reach.

A setup that receives any project secret exports no cache. On the base branch, other setups can leave downloaded
packages for this project's next job on the same machine. Shift copies package stores for npm, pnpm, Bun, Yarn,
pip, uv, Cargo, Go, Maven and Gradle. Other home files stay in the job.

## Tools and skills

MCP servers are started for every agent of the job. Write `${NAME}` where a secret belongs. Skills are instructions the
agents load when a task calls for them, beside those in the repository.

## Conversations

With each checkpoint the machine sends the agents' own record of their conversations to the hub, up to 32 MB, encrypted.
A retry, a follow-up or an answer continues there. When the record is missing, or the job has another agent now,
the new attempt starts from the job's log. It is removed with the job's other details.
