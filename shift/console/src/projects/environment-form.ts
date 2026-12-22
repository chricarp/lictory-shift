import { Failure } from "../lib/api.ts";
import { lines } from "../ui/form.tsx";

export const toPairs = (all: Record<string, string>) =>
  Object.entries(all)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
/** `NAME=value` a line. A value may hold more equals signs. */
export const fromPairs = (text: string) =>
  Object.fromEntries(
    lines(text).map((line) => {
      const at = line.indexOf("=");
      if (at < 1) throw new Failure("invalid", `Write “${line.slice(0, 40)}” as NAME=value.`);
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    }),
  );
