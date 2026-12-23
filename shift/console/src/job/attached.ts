import { MOST_FILES } from "@lictory/shift-contracts/api";
import { MAX_FILE } from "@lictory/shift-contracts/files";
import { toast } from "../ui/toast.tsx";

/** What goes along with a draft. A browser keeps no files for later, only what they were called. */
export type Attached = {
  files: readonly File[];
  /** Were attached before the page was loaded again. */
  missing?: readonly string[];
};
/** What was there and what of the given files can go along. What cannot is said. */
export function withFiles<T extends Attached>(
  have: T,
  given: readonly File[],
  say = toast,
): T & Attached {
  const files = [...have.files];
  const refused: string[] = [];
  for (const file of given) {
    const why = !file.size
      ? "it is empty"
      : file.size > MAX_FILE
        ? `it is larger than ${MAX_FILE / 2 ** 20} MB`
        : files.length >= MOST_FILES
          ? `${MOST_FILES} files are the most`
          : null;
    if (why) refused.push(`${file.name}: ${why}`);
    else files.push(file);
  }
  if (refused.length) say(`Not attached. ${refused.join(", ")}.`, true);
  const missing = have.missing?.filter((name) => !files.some((f) => f.name === name));
  return { ...have, files, ...(missing && { missing }) };
}
/** For the browser's storage, and back. */
export const forLater = <T extends Attached>(draft: T): T => {
  const missing = [...(draft.missing ?? []), ...draft.files.map((f) => f.name)];
  return { ...draft, files: [], missing };
};

/** Emptied, so that the same file can be chosen again. That empties the list it gave, too. */
export function picked(input: Pick<HTMLInputElement, "files" | "value">): File[] {
  const files = [...input.files!];
  input.value = "";
  return files;
}
