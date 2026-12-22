import type { DiffFile } from "@lictory/shift-contracts/work";
import { Check, ChevronRight, MessageSquare } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { cn } from "../lib/cn.ts";
import { visibleText } from "../lib/format.ts";
import type { Comment } from "./draft.ts";
import { fileTree, type Folder } from "./diff.ts";

export const statusLetter = {
  added: ["A", "text-success"],
  modified: ["M", "text-muted-foreground"],
  deleted: ["D", "text-destructive"],
  renamed: ["R", "text-ring"],
} as const;
export const Lines = ({ added, deleted }: { added: number; deleted: number }) => (
  <span className="shrink-0 font-mono text-xs tabular-nums">
    <span className="text-success">+{added}</span>{" "}
    <span className="text-destructive">−{deleted}</span>
  </span>
);

type Props = {
  current: string | null;
  viewed: (file: DiffFile) => boolean;
  comments: readonly Comment[];
  open: (path: string) => void;
};
export const FileTree = memo(function FileTree({
  files,
  ...props
}: Props & { files: readonly DiffFile[] }) {
  const top = useMemo(() => fileTree(files), [files]);
  return (
    <nav aria-label="Files">
      <Branch folder={top} depth={0} {...props} />
    </nav>
  );
});

function Branch({ folder, depth, ...props }: Props & { folder: Folder; depth: number }) {
  const { current, viewed, comments, open } = props;
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const indent = { paddingLeft: 8 + depth * 12 };
  const row =
    "flex min-h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-xs hover:bg-muted touch:min-h-9 focus-inset";
  return (
    <ul>
      {folder.folders.map((inner) => {
        const shut = closed.has(inner.path);
        return (
          <li key={inner.path}>
            <button
              type="button"
              aria-expanded={!shut}
              className={cn(row, "text-muted-foreground")}
              style={indent}
              onClick={() => {
                const next = new Set(closed);
                if (!next.delete(inner.path)) next.add(inner.path);
                setClosed(next);
              }}
            >
              <ChevronRight
                className={cn("size-3 shrink-0 transition-transform", !shut && "rotate-90")}
                aria-hidden
              />
              <span className="truncate" title={visibleText(inner.path)}>
                {visibleText(inner.name)}
              </span>
            </button>
            {!shut && <Branch folder={inner} depth={depth + 1} {...props} />}
          </li>
        );
      })}
      {folder.files.map((file) => {
        const [letter, color] = statusLetter[file.status];
        const said = comments.filter((c) => c.path === file.path).length;
        const seen = viewed(file);
        return (
          <li key={file.path}>
            <button
              type="button"
              aria-current={current === file.path || undefined}
              title={visibleText(file.path)}
              className={cn(row, "aria-[current]:bg-accent aria-[current]:font-medium")}
              style={indent}
              onClick={() => open(file.path)}
            >
              <span className={cn("w-3 shrink-0 text-center font-mono", color)}>
                <span aria-hidden>{letter}</span>
                <span className="sr-only">{file.status}</span>
              </span>
              <span className={cn("min-w-0 flex-1 truncate", seen && "text-muted-foreground")}>
                {visibleText(file.path.split("/").at(-1)!)}
              </span>
              {said > 0 && (
                <span className="flex items-center gap-0.5 text-warning tabular-nums">
                  <MessageSquare className="size-3" aria-label="Comments" />
                  {said}
                </span>
              )}
              {seen ? (
                <Check className="size-3.5 shrink-0 text-success" aria-label="Viewed" />
              ) : (
                <Lines added={file.additions} deleted={file.deletions} />
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
