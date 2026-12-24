import type { Terminal } from "@xterm/headless";

// What a program printed, as text on this page: lines that the terminal broke are whole again, so they
// fit a phone, and a link in them can be found.

export type Run = { text: string; look: string };

const colors: Record<number, string> = {
  1: "text-destructive",
  2: "text-success",
  3: "text-warning",
  8: "text-muted-foreground",
  9: "text-destructive",
  10: "text-success",
  11: "text-warning",
};
const CURSOR = "bg-foreground text-background";

export function linesOf(term: Terminal): Run[][] {
  const { active } = term.buffer;
  const lines: Run[][] = [];
  const cursor = active.baseY + active.cursorY;
  const cell = active.getNullCell();
  for (let y = 0; y < active.length; y++) {
    const row = active.getLine(y);
    if (!row) continue;
    if (!row.isWrapped || !lines.length) lines.push([]);
    const line = lines.at(-1)!;
    const more = active.getLine(y + 1)?.isWrapped;
    const end = Math.max(
      more ? row.length : row.translateToString(true).length,
      y === cursor ? active.cursorX + 1 : 0,
    );
    for (let x = 0; x < end; x++) {
      if (!row.getCell(x, cell) || cell.getWidth() === 0) continue;
      const here = y === cursor && x === active.cursorX;
      const look = here
        ? CURSOR
        : [
            cell.isInverse() ? CURSOR : cell.isFgPalette() && colors[cell.getFgColor()],
            cell.isDim() && "text-muted-foreground",
            cell.isBold() && "font-semibold",
          ]
            .filter(Boolean)
            .join(" ");
      const text = cell.getChars() || " ";
      const last = line.at(-1);
      if (last?.look === look) last.text += text;
      else line.push({ text, look });
    }
  }
  while (lines.length > 1 && !lines.at(-1)!.length) lines.pop();
  return lines;
}

/** The vendor's page in what was printed, if it is one of these. A program's word alone opens nothing. */
export function vendorLink(texts: readonly string[], hosts: readonly string[]): string | null {
  const found = texts.flatMap((text) => text.match(/https:\/\/[^\s"'<>]+/g) ?? []);
  const theirs = found.filter((url) => {
    if (!URL.canParse(url)) return false;
    const { hostname, username, port } = new URL(url);
    return hosts.includes(hostname) && !username && !port;
  });
  return theirs.at(-1)?.replace(/[.,;:)]+$/, "") ?? null;
}
/** A code to type at the vendor's page. */
export const deviceCode = (texts: readonly string[]) =>
  texts.map((text) => /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/.exec(text)?.[0]).find(Boolean) ?? null;
