import { hostRule } from "@lictory/shift-contracts/network";
import { lines } from "../ui/form.tsx";

/** What is wrong with the first line that names no host, or null. */
export function hostProblem(text: string): string | null {
  for (const line of lines(text)) {
    const { error } = hostRule.safeParse(line);
    if (error) return `“${line}”: ${error.issues[0]!.message}`;
  }
  return null;
}
