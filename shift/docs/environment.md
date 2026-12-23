# What a job finds around its repository

Each project has an environment of its own. All of it needs machines with containers.

## Image

A job runs in the first of these:

1. the image named in the project's environment;
2. the image that `.devcontainer/devcontainer.json` names on the job's base branch, or with setup-only secrets the
   project's. Only `image` counts: a dev container that
   is built from a file has none until you build, push and name it. If it cannot be used, the log says why and the job
   runs in Shift's image;
3. Shift's image: Debian with Git, Node, pnpm, Yarn, Python, uv, a C compiler and the usual command line tools.

An image of your own needs no preparation. Shift puts its agents beside it in `/opt/shift` and changes nothing else.
It needs glibc 2.35 or newer (Debian 12, Ubuntu 22.04; Alpine does not work) and `git`, `tar`, `gzip` and `timeout`. In
the job its system is read-only and its user is Shift's, so install tools in the image or below the home folder.

The machine pulls the image with its own Docker sign-in, so a private registry needs `docker login` as the user of the
node. Whoever can change the base branch can choose the image. Where a machine or a project
[names the hosts](../node/README.md#network) jobs may reach, images come only from those too, also the images of services:
name `docker.io` for Docker Hub.

## Services

PostgreSQL, MySQL, Redis, or any image with a port. A service starts with the job, answers before setup begins, is reached
on `127.0.0.1` by that job alone, and is gone with it. The setup command and the agent find these variables, with the port and login
you gave the service:

| Service    | Variables                                                                |
| ---------- | ------------------------------------------------------------------------ |
| PostgreSQL | `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` |
| MySQL      | `MYSQL_URL`, `MYSQL_HOST`, `MYSQL_PWD`, user `root`, database `app`      |
| Redis      | `REDIS_URL`                                                              |

Each gets up to 1 GB of memory on top of the job's own, and is held like the agent: the same container runtime and CPU
limit, no rights, a read-only system. An image you name yourself may also start as root, change its user and write to its own system.

## Secrets

A secret is a variable. It is stored encrypted, never shown again, and hidden in logs.

- **Setup only** (default) gives the variable to the setup command, which then runs only on the project's base branch.
  Shift ends everything setup left running and looks through every file the job can reach. If the value is in one, the
  agent does not start, and the job names the file. So let tools read the variable: npm and pnpm take
  `_authToken=${NPM_TOKEN}` in `.npmrc` as it is written there, and others have variables of their own, such as
  `PIP_INDEX_URL`, `BUNDLE_…`, `COMPOSER_AUTH` or `CARGO_REGISTRIES_…_TOKEN`. Where a tool needs a file, end the setup
  command with `rm`. Where the tests need it, such as in an `.env`, choose **Setup and agent**.
- **Setup and agent**: the agent and everything it runs can read it, and send it wherever the job may connect. Use a key
  that can do little, and name the [hosts](../node/README.md#network) the job may reach.

**In the agent's work.** Shift pushes no commit with the value of a secret of the job, also not one that an earlier commit
holds and a later one removed. The agent is told once and can correct its commits. If it does not, the job fails and
names the file and the secret. What it saves meanwhile, and at the end, has the secret's name where the value was,
as one commit. The next attempt is told, and the log says so if such a file goes out unchanged. A binary file with a
secret stays as the base branch has it. A value that the base branch has already is not looked for.

**What is not looked for:** a value that is a single word (`production`), a cloud region, a path, a host, a mail address, an
address without a login of its own, or one on `127.0.0.1`. They are in honest work everywhere.

**What that costs:** dependencies the work itself adds or changes are not installed on a retry, a follow-up or a review.
The agent is told which command ran, and can install them without the secret. If your registry has them only with it,
merge the dependency first, or give the agent a read-only token of its own.

A reviewing agent's setup runs on the base branch too, with or without secrets, so the change prepares nothing for its judge.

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
