// A coding tool's request is forwarded byte for byte, so the gateway never builds the whole document: it
// finds what it needs where that stands.

type Problem = "invalid" | "model" | HostRule;
/** What would make a provider or model server go somewhere for a job. */
export type HostRule = "address" | "tool" | "field";
/** Refused before anything reached a provider. */
export class RequestProblem extends Error {
  readonly kind: Problem;
  constructor(message: string, kind: Problem = "invalid") {
    super(message);
    this.kind = kind;
  }
}
export const malformed = () => new RequestProblem("The request body is not a JSON object.");

export const QUOTE = 0x22;
const BACKSLASH = 0x5c;
export const isSpace = (c: number | undefined) =>
  c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;

/** The end of the string that starts at `at`, past its closing quote. */
export function stringEnd(body: Buffer, at: number): number {
  // Most strings are short, and text of code is full of quotes: calling out for each costs more than looking.
  let i = at + 1;
  for (const near = Math.min(body.length, i + 512); i < near; i++) {
    if (body[i] === QUOTE) return i + 1;
    if (body[i] === BACKSLASH) i++;
  }
  // `i` never stands between a backslash and what it escapes.
  const from = i;
  for (i = body.indexOf(QUOTE, i); i !== -1; i = body.indexOf(QUOTE, i + 1)) {
    let slashes = 0;
    while (i - 1 - slashes >= from && body[i - 1 - slashes] === BACKSLASH) slashes++;
    if (slashes % 2 === 0) return i + 1;
  }
  throw malformed();
}
export function valueEnd(body: Buffer, at: number): number {
  const first = body[at];
  if (first === QUOTE) return stringEnd(body, at);
  let depth = 0;
  for (let i = at; i < body.length; i++) {
    const c = body[i];
    if (c === QUOTE) i = stringEnd(body, i) - 1;
    else if (c === 0x7b || c === 0x5b) depth++;
    else if (c === 0x7d || c === 0x5d) {
      if (depth === 0) return i;
      if (--depth === 0) return i + 1;
    } else if (depth === 0 && (c === 0x2c || isSpace(c))) return i;
  }
  throw malformed();
}
export type Member = { start: number; end: number };
export function read<T>(body: Buffer, { start, end }: Member): T {
  try {
    return JSON.parse(body.toString("utf8", start, end)) as T;
  } catch {
    throw malformed();
  }
}
/** As a parser that ignores case would read it: Go's does, and Ollama is written in Go. */
export const folded = (key: string) => key.toUpperCase().toLowerCase();
