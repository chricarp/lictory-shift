import { Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { visibleText } from "../lib/format.ts";
import type { Store } from "../lib/store.ts";
import { Button, IconButton } from "../ui/button.tsx";
import type { Comment, Draft, Sent } from "./draft.ts";
import { settle } from "./draft.ts";

const lines = ({ from, to }: Comment) => (from === to ? `Line ${from}` : `Lines ${from}–${to}`);

export function CommentEditor({ comment, draft }: { comment: Comment; draft: Store<Draft> }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const at = `${comment.path}:${comment.side}:${comment.to}`;
  useEffect(() => {
    field.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const back = () =>
    document
      .querySelector<HTMLElement>(
        `[data-file="${CSS.escape(comment.path)}"] [data-line="${comment.side}:${comment.to}"]`,
      )
      ?.focus();
  const add = () => {
    draft.set(settle);
    back();
  };
  const cancel = () => {
    draft.set((d) => ({ ...d, open: null }));
    back();
  };
  return (
    <div ref={box} className="p-2.5">
      <div className="rounded-lg bg-card shadow-edge focus-within:shadow-[inset_0_0_0_1px_var(--ring)]">
        <textarea
          ref={field}
          value={comment.text}
          rows={2}
          aria-label={`Comment on ${lines(comment).toLowerCase()} of ${comment.path}`}
          placeholder="What should change here?"
          onChange={(e) => {
            const text = e.target.value;
            draft.set((d) => (d.open ? { ...d, open: { ...d.open, text } } : d));
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              if (comment.text.trim()) add();
            }
            // Words are not thrown away with a key.
            if (e.key === "Escape" && !comment.text.trim()) cancel();
          }}
          className="block field-sizing-content max-h-60 min-h-14 w-full resize-none bg-transparent px-3 py-2 text-[0.8125rem] leading-5 outline-none! touch:text-base"
        />
        <div className="flex items-center gap-2 px-2 pb-2">
          <span className="flex-1 pl-1 text-xs text-muted-foreground">{lines(comment)}</span>
          <Button size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={!comment.text.trim()} onClick={add}>
            Save draft
          </Button>
        </div>
      </div>
    </div>
  );
}

/** What the agent already got. Whether it answers the comment, a person sees in the lines. */
export const SentNote = ({
  comment,
  state,
}: {
  comment: Sent;
  state: "waits" | "same" | "changed";
}) => (
  <div className="px-3.5 py-2">
    <p className="text-xs text-muted-foreground">
      {lines(comment)} · sent on {comment.on} ·{" "}
      <span className={state === "same" ? "font-medium text-foreground" : ""}>
        {
          {
            waits: "no newer commit yet",
            same: "these lines did not change",
            changed: "these lines changed",
          }[state]
        }
      </span>
    </p>
    <p className="whitespace-pre-wrap wrap-anywhere text-[0.8125rem] leading-5">
      {visibleText(comment.text)}
    </p>
  </div>
);

export const CommentNote = ({
  comment,
  draft,
  moved = false,
}: {
  comment: Comment;
  draft: Store<Draft>;
  /** The file changed since: it still goes along with the code it was about. */
  moved?: boolean;
}) => (
  <div className="flex items-start gap-1 px-3.5 py-2">
    <div className="min-w-0 flex-1">
      <p className="text-xs text-muted-foreground">
        {lines(comment)}
        {moved && " · changed since"} · not sent yet
      </p>
      <p className="whitespace-pre-wrap wrap-anywhere text-[0.8125rem] leading-5">
        {visibleText(comment.text)}
      </p>
    </div>
    <IconButton
      label="Edit comment"
      onClick={() =>
        draft.set((d) => {
          const now = settle(d);
          return {
            ...now,
            comments: now.comments.filter((c) => c.id !== comment.id),
            open: comment,
          };
        })
      }
    >
      <Pencil aria-hidden />
    </IconButton>
    <IconButton
      label="Delete comment"
      onClick={() =>
        draft.set((d) => ({ ...d, comments: d.comments.filter((c) => c.id !== comment.id) }))
      }
    >
      <Trash2 aria-hidden />
    </IconButton>
  </div>
);
