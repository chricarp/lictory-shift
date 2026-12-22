/** Runs at once, then at most every `ms`, never dropping the last call. One schedule per key. */
export function throttleByKey(ms: number, run: (key: string) => void): (key: string) => void {
  const waiting = new Map<string, { again: boolean }>();
  const go = (key: string) => {
    run(key);
    const entry = { again: false };
    waiting.set(key, entry);
    setTimeout(() => {
      waiting.delete(key);
      if (entry.again) go(key);
    }, ms);
  };
  return (key) => {
    const entry = waiting.get(key);
    if (entry) entry.again = true;
    else go(key);
  };
}
