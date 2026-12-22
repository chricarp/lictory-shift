/**
 * The small repository a trial starts with. It lives beside the hub (`deploy/try`), so nobody needs
 * a code host to see an agent's first change.
 */
export const sample = {
  fullName: "sample/greet",
  name: "Sample",
  key: "TRY",
  task: "Add an option --shout that prints the greeting in capital letters.\n\nCover it with a test and mention it in the README.",
} as const;
