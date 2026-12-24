import { API } from "@lictory/shift-contracts/api";
import { imageType } from "@lictory/shift-contracts/files";
import { Lexer, type Token, type Tokens } from "marked";
import { Fragment, memo, type ReactNode } from "react";
import { visibleText, webLink } from "../lib/format.ts";
import { cn } from "../lib/cn.ts";
import { CopyButton } from "../ui/bits.tsx";
import { Picture } from "./files.tsx";

// Agents write Markdown, and what they write may come from a repository nobody trusts. Tokens become
// React elements, so there is no HTML to sanitize: tags show as text, images from elsewhere as links
// that load nothing, and only web and mail addresses and a job's files can be followed.

const ownFile = new RegExp(`^${API}/jobs/\\w+/files/\\w+$`);
export function safeHref(href: string): string | null {
  if (ownFile.test(href)) return href;
  const url = URL.parse(href);
  return url?.protocol === "mailto:" ? url.href : webLink(href);
}
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
const decode = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => entities[name]!);

const linkClass =
  "font-medium underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground";
function link(href: string, children: ReactNode, key: number, name: string) {
  const safe = safeHref(href);
  if (safe && ownFile.test(href) && imageType(name))
    return <Picture key={key} href={safe} name={name} small />;
  return safe ? (
    <a
      key={key}
      href={safe}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className={linkClass}
    >
      {children}
    </a>
  ) : (
    <Fragment key={key}>{children}</Fragment>
  );
}

const inline = (tokens: readonly Token[] | undefined): ReactNode =>
  tokens?.map((token, key) => {
    const children = "tokens" in token ? inline(token.tokens) : undefined;
    switch (token.type) {
      case "strong":
        return (
          <strong key={key} className="font-semibold">
            {children}
          </strong>
        );
      case "em":
        return <em key={key}>{children}</em>;
      case "del":
        return <del key={key}>{children}</del>;
      case "codespan":
        return (
          <code
            key={key}
            className="rounded-[5px] bg-muted px-1 py-0.5 font-mono text-[0.9em] break-words"
          >
            {decode((token as Tokens.Codespan).text)}
          </code>
        );
      case "br":
        return <br key={key} />;
      case "link":
        return link((token as Tokens.Link).href, children, key, (token as Tokens.Link).text);
      case "image": {
        const { href, text } = token as Tokens.Image;
        return link(href, text || href, key, text);
      }
      case "html":
        return <Fragment key={key}>{token.raw}</Fragment>;
      default:
        return (
          <Fragment key={key}>
            {children ?? decode("text" in token ? (token.text as string) : token.raw)}
          </Fragment>
        );
    }
  });

const headings = [
  "text-base",
  "text-[0.9375rem]",
  "text-sm",
  "text-[0.8125rem]",
  "text-[0.8125rem]",
  "text-[0.8125rem]",
];
function block(token: Token, key: number): ReactNode {
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "heading": {
      const { depth, tokens } = token as Tokens.Heading;
      // The page has its own headings; a message must not reorder them.
      return (
        <p
          key={key}
          role="heading"
          aria-level={Math.min(6, depth + 2)}
          className={cn("mt-4 font-semibold first:mt-0", headings[depth - 1])}
        >
          {inline(tokens)}
        </p>
      );
    }
    case "code": {
      const { text, lang } = token as Tokens.Code;
      return (
        <div key={key} className="group relative my-2.5 rounded-lg bg-code shadow-edge">
          <pre
            tabIndex={0}
            aria-label={lang ? `${lang} code` : "Code"}
            className="max-h-96 overflow-auto px-3 py-2.5 pr-10 font-mono text-xs leading-5"
          >
            {text}
          </pre>
          <span className="absolute top-1 right-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100">
            <CopyButton text={text} label="Copy code" />
          </span>
        </div>
      );
    }
    case "blockquote":
      return (
        <blockquote key={key} className="my-2 border-l-2 pl-3 text-muted-foreground">
          {(token as Tokens.Blockquote).tokens.map(block)}
        </blockquote>
      );
    case "hr":
      return <hr key={key} className="my-4" />;
    case "list": {
      const { ordered, start, items } = token as Tokens.List;
      const children = items.map((item, i) => (
        <li key={i} className={cn("my-0.5 pl-0.5", item.task && "-ml-5 list-none")}>
          {item.task && (
            <input
              type="checkbox"
              checked={Boolean(item.checked)}
              readOnly
              disabled
              aria-label={item.checked ? "Done" : "Not done"}
              className="mr-2 size-3.5 translate-y-0.5"
            />
          )}
          {item.tokens.map((t, n) =>
            t.type === "text" ? (
              <Fragment key={n}>{inline("tokens" in t && t.tokens ? t.tokens : [t])}</Fragment>
            ) : t.type === "checkbox" ? null : (
              block(t, n)
            ),
          )}
        </li>
      ));
      return ordered ? (
        <ol
          key={key}
          start={start === "" ? 1 : start}
          className="my-2 list-decimal pl-5 marker:text-muted-foreground"
        >
          {children}
        </ol>
      ) : (
        <ul key={key} className="my-2 list-disc pl-5 marker:text-muted-foreground">
          {children}
        </ul>
      );
    }
    case "table": {
      const { header, rows } = token as Tokens.Table;
      return (
        <div
          key={key}
          role="region"
          aria-label="Table"
          tabIndex={0}
          className="my-2.5 overflow-x-auto rounded-lg shadow-edge"
        >
          <table className="w-full text-left">
            <thead className="bg-tray text-xs">
              <tr>
                {header.map((cell, i) => (
                  <th key={i} scope="col" className="px-3 py-1.5 font-semibold">
                    {inline(cell.tokens)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((cells, i) => (
                <tr key={i} className="border-t">
                  {cells.map((cell, n) => (
                    <td key={n} className="px-3 py-1.5 align-top">
                      {inline(cell.tokens)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "html":
      return (
        <p key={key} className="my-2 whitespace-pre-wrap">
          {token.raw.trimEnd()}
        </p>
      );
    default:
      return (
        <p key={key} className="my-2">
          {inline("tokens" in token && token.tokens ? token.tokens : [token])}
        </p>
      );
  }
}

export const Markdown = memo(function Markdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const content = visibleText(text);
  let body: ReactNode;
  try {
    if (content.length <= 64000)
      body = new Lexer({ gfm: true, breaks: true }).lex(content).map(block);
  } catch {
    // Deeply nested Markdown can exceed the parser's stack.
  }
  return (
    <div
      className={cn(
        "text-sm leading-6 wrap-anywhere [&>:first-child]:mt-0 [&>:last-child]:mb-0",
        className,
      )}
    >
      {body ?? <p className="whitespace-pre-wrap">{content}</p>}
    </div>
  );
});
