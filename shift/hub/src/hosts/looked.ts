/**
 * What each pull request was like when Shift last looked at it closely. A close look costs several of
 * a host's limited requests, a list of all of them one. Lost with the process: then each is new.
 */
const marks = new Map<string, { mark: string; at: number }>();
const MOST = 20_000;
/** How long a mark is believed. A list does not show everything. */
export const LOOK_AGAIN_MS = 60 * 60_000;

export function looked(key: string, mark: string) {
  marks.delete(key);
  marks.set(key, { mark, at: Date.now() });
  if (marks.size > MOST) marks.delete(marks.keys().next().value!);
}
/** Null: nothing to look at again. Otherwise the more urgent, the lower. */
export function due(key: string, mark: string): number | null {
  const last = marks.get(key);
  if (!last) return 1;
  if (last.mark !== mark) return 0;
  return last.at < Date.now() - LOOK_AGAIN_MS ? 2 : null;
}
