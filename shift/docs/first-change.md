# Your first change

1. **Say what you want.** Start a job and write it as you would for a colleague: what should be different, and how one
   can tell. The project and its agent are chosen already.
2. **Leave.** The agent works in a container of its own, on a copy of the repository. It keeps going when you close the
   browser. If it needs an answer, the job waits for you and says so.
3. **Look at the change.** When the job is done it shows what changed, file by file, and what the agent says about it.
4. **Send it back or take it.** Write what is missing and the same agent goes on. With a connected code host the change
   is a pull request with your checks and your reviewers. Without one it is a patch to download. Connect a code host
   later, choose it for the project, and the same job can still publish it.

Shift never merges by itself unless you allow that for a project.

## Good first jobs

Something small that a test can prove: a bug with steps to repeat it, a missing test, an option for a command. "Improve
the code" gives an agent nothing to be right about.

## When it does not go well

| What you see                                   | What to do                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| The job waits for a machine                    | Add one under Machines, or wait until a running job ends.                                               |
| The provider refuses the key, or has no credit | Settings, Agents and models shows what it said. The job goes on when that is fixed.                     |
| The agent cannot install packages              | [Companies' networks](networks.md) shows what jobs may reach.                                           |
| Tests need a database or another tool          | Set a setup command in the project, or [your own image](../node/README.md#tools-for-your-repositories). |
