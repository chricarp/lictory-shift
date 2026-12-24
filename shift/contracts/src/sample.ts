/**
 * The small repository a trial starts with. It lives beside the hub (`deploy/try.sh`), so nobody needs
 * a code host to see an agent repair a broken default branch, and to merge that.
 */
export const sample = {
  /** Only the hub and its machine reach it: no browser, and no clone of one's own. */
  origin: "http://localhost:4801",
  fullName: "sample/greet",
  name: "Sample",
  key: "TRY",
} as const;
