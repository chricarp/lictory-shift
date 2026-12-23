/**
 * The small repository a trial starts with. It lives beside the hub (`deploy/try`), so nobody needs
 * a code host to see an agent repair a broken default branch.
 */
export const sample = {
  fullName: "sample/greet",
  name: "Sample",
  key: "TRY",
  task: "The tests on main fail since the last commit.\n\nFind out why and repair it. Leave the tests as they are.",
} as const;
