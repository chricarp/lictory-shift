/** Hides known secrets in text and in anything that holds text. */
export type Redactor = {
  add(...secrets: (string | null | undefined)[]): void;
  text(value: string): string;
  /** For text that is still growing: also holds back an end that could be the start of a secret. */
  partial(value: string): string;
  deep<T>(value: T): T;
};

const MARK = "[redacted]";

export function redactor(...initial: (string | null | undefined)[]): Redactor {
  // Longest first, so a secret that contains another is replaced whole.
  let known: string[] = [];
  const add = (...secrets: (string | null | undefined)[]) => {
    const forms = new Set(known);
    for (const secret of secrets) {
      // Short values such as "true" or a port would blank half the log.
      if (!secret || secret.length < 8) continue;
      const base64 = Buffer.from(secret).toString("base64");
      for (const form of [
        secret,
        base64,
        base64.replace(/=+$/, ""),
        encodeURIComponent(secret),
        JSON.stringify(secret).slice(1, -1),
      ])
        forms.add(form);
      // A key file is printed line by line.
      for (const line of secret.split("\n")) if (line.trim().length >= 16) forms.add(line.trim());
    }
    known = [...forms].toSorted((a, b) => b.length - a.length);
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
