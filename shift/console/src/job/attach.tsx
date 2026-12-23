import { MOST_FILES } from "@lictory/shift-contracts/api";
import { MAX_FILE } from "@lictory/shift-contracts/files";
import { Paperclip, X } from "lucide-react";
import { useRef, type ClipboardEvent, type DragEvent } from "react";
import { visibleText } from "../lib/format.ts";
import { IconButton } from "../ui/button.tsx";
import { toast } from "../ui/toast.tsx";

/** What was there and what of the given files can go along. */
export function withFiles(have: readonly File[], given: Iterable<File>): File[] {
  const files = [...given];
  const large = files.find((f) => f.size > MAX_FILE);
  if (large) toast(`${large.name} is larger than ${MAX_FILE / 2 ** 20} MB.`, true);
  return [...have, ...files.filter((f) => f.size && f.size <= MAX_FILE)].slice(0, MOST_FILES);
}
/** Files that are dropped on a form or pasted into it. */
export const takesFiles = (take: (files: FileList) => void) => ({
  onDragOver: (e: DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) e.preventDefault();
  },
  onDrop: (e: DragEvent) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    take(e.dataTransfer.files);
  },
  onPaste: (e: ClipboardEvent) => {
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    take(e.clipboardData.files);
  },
});
export function AttachButton({
  take,
  disabled,
}: {
  take: (files: FileList) => void;
  disabled: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          take(e.target.files!);
          e.target.value = "";
        }}
      />
      <IconButton label="Attach files" disabled={disabled} onClick={() => picker.current!.click()}>
        <Paperclip aria-hidden />
      </IconButton>
    </>
  );
}

/** Something that goes along with what is written. */
export const Along = ({
  name,
  file = false,
  remove,
}: {
  name: string;
  file?: boolean;
  remove: () => void;
}) => (
  <li className="flex max-w-full min-w-0 items-center rounded-full bg-muted pl-3 text-xs shadow-edge">
    {file && <Paperclip aria-hidden className="mr-1.5 size-3 shrink-0" />}
    <span className="truncate">{visibleText(name)}</span>
    <IconButton label={`Remove: ${name}`} onClick={remove}>
      <X aria-hidden />
    </IconButton>
  </li>
);
