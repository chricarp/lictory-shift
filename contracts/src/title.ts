/**
 * The name an agent gave its change on a line of its own, and what it said without that line. In a list,
 * a quote or code it speaks of some other title.
 */
export function titled(said: string): { title: string | null; rest: string } {
  const code = [...said.matchAll(/^ {0,3}(```+|~~~+)[\s\S]*?(?:^ {0,3}\1|$(?![\s\S]))/gm)];
  const line = [...said.matchAll(/^ {0,3}(?:#+[ \t]+)?[*_]*title[*_]*:[ \t]*(.+)$/gim)].find(
    ({ index }) => !code.some((c) => c.index < index && index < c.index + c[0].length),
  );
  const title = line?.[1]!
    .replace(/^[\s*_"'`“]+|[\s*_"'`”.]+$/g, "")
    // Told as one line everywhere, whatever the agent hid in it.
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    // Code hosts call whoever a title or a commit names. A package keeps its scope.
    .replace(/(?<![\w/])@(?=[\w-]+(?![\w/-]))/g, "")
    .slice(0, 120)
    .trim();
  if (!line || !title) return { title: null, rest: said };
  const rest = said.slice(0, line.index) + said.slice(line.index + line[0].length);
  return { title, rest: rest.trim() };
}
