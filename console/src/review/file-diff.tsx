import {
  Fragment,
  memo,
  useMemo,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import "./diff.css";
import { cn } from "../lib/cn.ts";
import { visibleText } from "../lib/format.ts";
import { beside, type Hunk, type Line, type Side } from "./diff.ts";
import { sideOf } from "./draft.ts";
import { useTokens, type Token } from "./highlight.ts";

/** Tabs are code. Everything else that could disguise it is shown. */
const codeText = (text: string) => text.split("\t").map(visibleText).join("\t");

/** Cuts tokens where the changed part begins and ends. */
function pieces(tokens: readonly Token[], mark: Line["mark"]) {
  if (!mark) return [{ marked: false, tokens }];
  const parts = [false, true, false].map((marked) => ({ marked, tokens: [] as Token[] }));
  let at = 0;
  for (const [text, kind] of tokens) {
    const cuts = [0, mark[0] - at, mark[1] - at, text.length].map((n) =>
      Math.max(0, Math.min(text.length, n)),
    );
    parts.forEach((part, i) => {
      const piece = text.slice(cuts[i], cuts[i + 1]);
      if (piece) part.tokens.push([piece, kind]);
    });
    at += text.length;
  }
  return parts;
}
const Code = ({ line, tokens }: { line: Line; tokens: readonly Token[] | undefined }) =>
  pieces(tokens ?? [[line.text, null]], line.mark).map(({ marked, tokens }, i) => {
    const text = tokens.map(([text, kind], n) =>
      kind ? (
        <span key={n} data-hl={kind}>
          {codeText(text)}
        </span>
      ) : (
        codeText(text)
      ),
    );
    return marked ? <mark key={i}>{text}</mark> : <Fragment key={i}>{text}</Fragment>;
  });

const sign = { add: "+", del: "−", context: "" };
const says = { add: ", added", del: ", removed", context: "" };
/** The number is the way to a comment on its line. */
function Cells({
  line,
  side,
  tokens,
  first,
  still,
}: {
  line: Line | null;
  side: Side;
  tokens: readonly Token[] | undefined;
  first: boolean;
  still: boolean;
}) {
  if (!line)
    return (
      <>
        <td className="number bg-muted/60" />
        <td className="bg-muted/60" />
      </>
    );
  const number = side === "old" ? line.old : line.new;
  return (
    <>
      <td className="number">
        <button
          type="button"
          data-line={`${side}:${number}`}
          tabIndex={first ? 0 : -1}
          disabled={still}
          aria-label={`Comment on line ${number}${says[line.kind]}`}
        >
          {number}
        </button>
      </td>
      <td className="code" data-kind={line.kind} data-sign={sign[line.kind]}>
        <Code line={line} tokens={tokens} />
      </td>
    </>
  );
}

type RowProps = {
  left: Line | null;
  right: Line | null;
  leftTokens: readonly Token[] | undefined;
  rightTokens: readonly Token[] | undefined;
  split: boolean;
  chosen: boolean;
  first: boolean;
  still: boolean;
};
const Row = memo(function Row({
  left,
  right,
  leftTokens,
  rightTokens,
  split,
  chosen,
  first,
  still,
}: RowProps) {
  const line = right ?? left!;
  return (
    <tr data-chosen={chosen || undefined}>
      {split ? (
        <>
          <Cells line={left} side="old" tokens={leftTokens} first={first} still={still} />
          <Cells line={right} side="new" tokens={rightTokens} first={false} still={still} />
        </>
      ) : (
        <Cells
          line={line}
          side={sideOf(line)}
          tokens={right ? rightTokens : leftTokens}
          first={first}
          still={still}
        />
      )}
    </tr>
  );
});

export type LineAt = { side: Side; number: number };
/** One file's changed lines. Without `onLine` it is only to read. */
export function FileDiff({
  path,
  hunks,
  split = false,
  onLine,
  chosen,
  after,
}: {
  path: string;
  hunks: readonly Hunk[];
  split?: boolean;
  onLine?: (at: LineAt, extend: boolean) => void;
  chosen?: (at: LineAt) => boolean;
  /** What stands below a line: its comments. */
  after?: (at: LineAt) => ReactNode;
}) {
  const tokens = useTokens(path, hunks);
  const rows = useMemo(
    () =>
      hunks.map((h) =>
        split
          ? beside(h.lines)
          : h.lines.map((l) => (l.kind === "del" ? ([l, null] as const) : ([null, l] as const))),
      ),
    [hunks, split],
  );
  const lineOf = (target: EventTarget): LineAt | null => {
    const [side, number] =
      (target as HTMLElement).closest<HTMLElement>("[data-line]")?.dataset.line?.split(":") ?? [];
    return side ? { side: side as Side, number: Number(number) } : null;
  };
  const press = (event: MouseEvent) => {
    const at = lineOf(event.target);
    if (at) onLine?.(at, event.shiftKey);
  };
  const move = (event: KeyboardEvent<HTMLTableElement>) => {
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || !lineOf(event.target)) return;
    event.preventDefault();
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-line]")];
    const next =
      all[all.indexOf(event.target as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1)];
    next?.focus();
    next?.scrollIntoView({ block: "nearest" });
  };
  const wide = split ? 4 : 2;
  return (
    <table
      className={cn("diff", !onLine && "still")}
      role="presentation"
      onClick={press}
      onKeyDown={move}
    >
      <colgroup>
        <col className="w-11" />
        <col />
        {split && <col className="w-11" />}
        {split && <col />}
      </colgroup>
      <tbody>
        {hunks.map((hunk, h) => (
          <Fragment key={h}>
            <tr data-hunk>
              <td
                colSpan={wide}
                className={cn(
                  "truncate bg-muted/70 pl-16! text-[0.6875rem] text-muted-foreground",
                  !hunk.header && "h-1.5",
                )}
              >
                {visibleText(hunk.header)}
              </td>
            </tr>
            {rows[h]!.map(([left, right], i) => {
              const at = [
                left && { side: "old" as const, number: left.old! },
                right && { side: "new" as const, number: right.new! },
              ].filter((v) => v !== null);
              const below = after && at.map(after).filter(Boolean);
              return (
                <Fragment key={i}>
                  <Row
                    left={left}
                    right={right}
                    leftTokens={left ? tokens?.get(left) : undefined}
                    rightTokens={right ? tokens?.get(right) : undefined}
                    split={split}
                    chosen={chosen ? at.some(chosen) : false}
                    first={h === 0 && i === 0}
                    still={!onLine}
                  />
                  {below && below.length > 0 && (
                    <tr>
                      <td colSpan={wide} className="border-y bg-background font-sans">
                        {below}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}
