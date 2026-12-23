/** The name an agent gave its change on a line of its own, and what it said without that line. */
export function titled(said: string): { title: string | null; rest: string } {
  const line = /^[ \t]*(?:[*_#>`-]+[ \t]*)*title[*_]*:[ \t]*(.+)$/im.exec(said);
  const title = line?.[1]!
    .replace(/^[\s*_"'`“]+|[\s*_"'`”.]+$/g, "")
    // Told as one line everywhere, whatever the agent hid in it.
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .slice(0, 120)
    .trim();
  if (!line || !title) return { title: null, rest: said };
  const rest = said.slice(0, line.index) + said.slice(line.index + line[0].length);
  return { title, rest: rest.trim() };
}
