import { Paperclip, X } from "lucide-react";
import { useRef, type ClipboardEvent, type DragEvent } from "react";
import { visibleText } from "../lib/format.ts";
import { IconButton } from "../ui/button.tsx";
import { picked, type Attached } from "./attached.ts";

/** Files that are dropped on a form or pasted into it. */
export const takesFiles = (take: (files: File[]) => void) => ({
  onDragOver: (e: DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) e.preventDefault();
  },
  onDrop: (e: DragEvent) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    take([...e.dataTransfer.files]);
  },
  onPaste: (e: ClipboardEvent) => {
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    take([...e.clipboardData.files]);
  },
});
export function AttachButton({
  take,
  disabled,
}: {
  take: (files: File[]) => void;
  disabled: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={picker} type="file" multiple hidden onChange={(e) => take(picked(e.target))} />
      <IconButton label="Attach files" disabled={disabled} onClick={() => picker.current!.click()}>
        <Paperclip aria-hidden />
      </IconButton>
    </>
  );
}

export const AttachedFiles = <T extends Attached>({
  draft,
  change,
}: {
  draft: T;
  change: (run: (now: T) => T) => void;
}) => (
  <>
    {draft.files.map((file, i) => (
      <Along
        key={`${file.name}${i}`}
        name={file.name}
        file
        remove={() => change((d) => ({ ...d, files: d.files.filter((f) => f !== file) }))}
      />
    ))}
    {draft.missing?.map((name) => (
      <Along
        key={`missing ${name}`}
        name={`${name}: attach it again`}
        file
        remove={() => change((d) => ({ ...d, missing: d.missing!.filter((m) => m !== name) }))}
      />
    ))}
  </>
);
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
