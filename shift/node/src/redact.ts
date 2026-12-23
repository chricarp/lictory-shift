/** Hides known secrets in text and in anything that holds text. */
export type Redactor = {
  /** Returns what forgets them again: a node runs for months and every push has a credential of its own. */
  add(...secrets: (string | null | undefined)[]): () => void;
  text(value: string): string;
  /** For text that is still growing: also holds back an end that could be the start of a secret. */
  partial(value: string): string;
  deep<T>(value: T): T;
};

const MARK = "[redacted]";

/** A value as it is, and as configuration, addresses, JSON and the header of a basic sign-in have it. */
export function formsOf(value: string): string[] {
  const bytes = Buffer.from(value);
  const url = encodeURIComponent(value);
  const strict = url.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  // Behind a user name it can begin at any of three places in a group. What the neighbours change is left out.
  const within = [0, 1, 2].map((at) =>
    Buffer.concat([Buffer.alloc(at), bytes])
      .toString("base64")
      .slice(Math.ceil((at * 8) / 6), Math.floor(((at + bytes.length) * 8) / 6)),
  );
  const base64 = [bytes.toString("base64"), ...within];
  return [
    ...new Set([
      value,
      url,
      strict,
      strict.replace(/%../g, (code) => code.toLowerCase()),
      JSON.stringify(value).slice(1, -1),
      ...base64,
      ...base64.map((form) => form.replaceAll("+", "-").replaceAll("/", "_")),
    ]),
  ];
}

export function redactor(...initial: (string | null | undefined)[]): Redactor {
  // Longest first, so a secret that contains another is replaced whole.
  let known: string[] = [];
  const added = new Set<Set<string>>();
  const sort = () => {
    known = [...new Set([...added].flatMap((forms) => [...forms]))].toSorted(
      (a, b) => b.length - a.length,
    );
  };
  const add = (...secrets: (string | null | undefined)[]) => {
    const forms = new Set<string>();
    for (const secret of secrets) {
      // Short values such as "true" or a port would blank half the log.
      if (!secret || secret.length < 8) continue;
      for (const form of formsOf(secret)) forms.add(form);
      // A key file is printed line by line.
      for (const line of secret.split("\n")) if (line.trim().length >= 16) forms.add(line.trim());
    }
    if (!forms.size) return () => {};
    added.add(forms);
    sort();
    return () => {
      if (added.delete(forms)) sort();
    };
  };
  const text = (value: string) =>
    known.reduce(
      (out, secret) => (out.includes(secret) ? out.replaceAll(secret, MARK) : out),
      value,
    );
  const deep = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(deep);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), deep(v)]));
    return value;
  };
  add(...initial);
  return {
    add,
    text,
    partial(value) {
      const clean = text(value);
      let hold = 0;
      for (const secret of known)
        for (let n = Math.min(secret.length - 1, clean.length); n > hold; n--)
          if (clean.endsWith(secret.slice(0, n))) {
            hold = n;
            break;
          }
      return hold ? clean.slice(0, -hold) : clean;
    },
    deep: deep as <T>(value: T) => T,
  };
}
