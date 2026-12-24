import type { Readable } from "node:stream";
import { formsOf } from "./redact.ts";

// Finds the secrets of a job where they must not be: in what setup leaves for the agent, and in what
// goes to the code host. A changed form, such as an archive, hides one from it.

export type Secret = { name: string; value: string };
/** One value to look for, in each form a file could have it. None holds a line break. */
export type Mark = { name: string; forms: string[] };
/** Where one was. No file: it is in a commit's message or a file's name. */
export type Leak = { name: string; path: string | null };

/** Shorter values are everywhere. The hub takes none for a project's secret. */
const SHORTEST = 8;
/** So are these, which people pass beside their secrets, and honest work has them in it. */
const ORDINARY = [
  // production
  /^(?:[A-Z]?[a-z]{1,14}|[A-Z]{1,15})$/,
  // eu-west-1
  /^[a-z]{2,9}-[a-z]{2,}-?\d{1,2}$/,
  // /etc/ssl/certs/company.pem
  /^(?:~|\.{1,2})?(?:\/[a-z0-9._-]+)+\/?$/,
  // A host or a mail address
  /^(?:[a-z0-9._+-]+@)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?$/,
];

/** A line of a key file or of credentials, and not one that every file of its kind has. */
const telling = (line: string) =>
  (line.match(/[A-Za-z0-9+]{16,}/g) ?? []).some((run) => /\d/.test(run) && /[A-Za-z]/.test(run));

const urlOf = (value: string) =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && URL.canParse(value) ? new URL(value) : null;
/** What signs in at an address, if anything does. */
function loginOf({ username, password }: URL): string {
  try {
    return decodeURIComponent(password || username);
  } catch {
    return password || username;
  }
}
function ordinary(value: string): boolean {
  const url = urlOf(value);
  // A login that only this machine takes opens nothing elsewhere.
  if (url && /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) return true;
  if (telling(value)) return false;
  if (!url) return ORDINARY.some((form) => form.test(value));
  const login = loginOf(url);
  return (
    (!login || ORDINARY[0]!.test(login)) &&
    !/[?&#][^=]*(?:pass|pwd|token|key|secret|sig|auth)/i.test(url.search + url.hash)
  );
}

export function marksOf(secrets: Secret[]): Mark[] {
  return secrets.flatMap(({ name, value }) => {
    const whole = value.trim();
    if (whole.length < SHORTEST || ordinary(whole)) return [];
    const url = urlOf(whole);
    // Tools keep the login of an address apart from it.
    const marks: Mark[] = url ? marksOf([{ name, value: loginOf(url) }]) : [];
    const add = (text: string) => {
      // Setup may write a key file line by line, or out of the JSON it came in.
      const lines = text.split(/\r?\n|\\n/).map((line) => line.trim());
      marks.push({ name, forms: formsOf(text).filter((form) => !form.includes("\n")) });
      if (lines.length < 2) return;
      const some = lines.filter(telling);
      const longest = lines.toSorted((a, b) => b.length - a.length)[0]!;
      for (const line of some.length ? some : [longest])
        if (line.length >= SHORTEST) marks.push({ name, forms: [line] });
    };
    add(whole);
    // Files are often stored in base64, and unpacked by setup.
    if (/^[A-Za-z0-9+/\s]{24,}={0,2}$/.test(whole)) {
      const plain = Buffer.from(whole, "base64").toString("latin1").trim();
      if (/^[\t\n\r -~]{8,}$/.test(plain)) add(plain);
    }
    return marks;
  });
}

/** Which of these a stream of bytes holds, also where two of its pieces meet. */
export async function search(stream: Readable, marks: Mark[]): Promise<Mark[]> {
  let wanted = marks.flatMap((mark) =>
    mark.forms.map((form) => ({ mark, bytes: Buffer.from(form) })),
  );
  const reach = Math.max(0, ...wanted.map(({ bytes }) => bytes.length - 1));
  const found = new Set<Mark>();
  let end = Buffer.alloc(0);
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const seam = Buffer.concat([end, chunk.subarray(0, reach)]);
    for (const { mark, bytes } of wanted)
      if (chunk.includes(bytes) || seam.includes(bytes)) found.add(mark);
    if (found.size) wanted = wanted.filter(({ mark }) => !found.has(mark));
    end = Buffer.concat([end, chunk.subarray(-reach || chunk.length)]).subarray(-reach || Infinity);
  }
  return [...found];
}

/** The same content with `${NAME}` where a secret was. */
export function without(content: Buffer, marks: Mark[]): Buffer {
  const forms = marks
    .flatMap(({ name, forms }) => forms.map((form) => ({ name, form })))
    .toSorted((a, b) => b.form.length - a.form.length);
  // One character is one byte.
  let text = content.toString("latin1");
  for (const { name, form } of forms)
    text = text.replaceAll(Buffer.from(form).toString("latin1"), () => `\${${name}}`);
  return Buffer.from(text, "latin1");
}

const few = (leaks: Leak[], where: (path: string) => string) => {
  const all = [...new Set(leaks.map((l) => where(l.path ?? "a commit message or file name")))];
  return all.slice(0, 5).join(", ") + (all.length > 5 ? ` and ${all.length - 5} more` : "");
};
/** Names files and secrets, never a value. */
export const describe = (leaks: Leak[], where = (path: string) => path) =>
  `${[...new Set(leaks.map((l) => l.name))].join(", ")} in ${few(leaks, where)}`;

/**
 * Prints each file below `$2` that holds one of the lines of its input. In a container, `$1`, it looks
 * at every place a job can write to, which its mounts tell: an image has volumes too.
 */
export const LEFT = `
container=$1 root=$2; set -- "$2"
if [ -n "$container" ]; then
  while read -r _ at kind how _; do
    case $kind in proc|sysfs|cgroup*|devpts|mqueue) continue;; esac
    # Runtimes mount single devices too, and reading /dev/zero never ends.
    if [ "$at" = "$root" ] || { [ ! -d "$at" ] && [ ! -f "$at" ]; }; then continue; fi
    case $how in rw*) set -- "$@" "$at";; esac
  done < /proc/mounts
fi
# Without -a, which would hold a large file of zeros in memory as one line.
LC_ALL=C exec grep -rlF -D skip -Z -f - -- "$@"
`;
