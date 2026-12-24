import { filePath, imageType } from "@lictory/shift-contracts/files";
import { Paperclip } from "lucide-react";
import { cn } from "../lib/cn.ts";
import { visibleText } from "../lib/format.ts";

/** An image as it is, in a height that does not change when it loads. It opens in full. */
export const Picture = ({ href, name, small }: { href: string; name: string; small?: boolean }) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    title={visibleText(name)}
    className={cn(
      "inline-block max-w-full overflow-hidden rounded-lg bg-code align-top shadow-edge",
      small ? "h-28" : "h-48",
    )}
  >
    <img
      src={href}
      alt={visibleText(name)}
      loading="lazy"
      className="h-full min-w-16 max-w-full object-contain text-xs text-muted-foreground"
    />
  </a>
);

export type JobFile = { id: string; name: string };
/** What the agent handed over: images to look at, everything else to download. */
export function JobFiles({
  jobId,
  files,
  small,
}: {
  jobId: string;
  files: readonly JobFile[];
  small?: boolean;
}) {
  const [images, others] = [true, false].map((image) =>
    files.filter((file) => !!imageType(file.name) === image),
  ) as [JobFile[], JobFile[]];
  return (
    <div className="space-y-2">
      {images.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {images.map((file) => (
            <li key={file.id} className="max-w-full">
              <Picture href={filePath(jobId, file.id)} name={file.name} {...(small && { small })} />
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <ul className="flex flex-wrap gap-x-4 text-xs">
          {others.map((file) => (
            <li key={file.id} className="min-w-0">
              <a
                href={filePath(jobId, file.id)}
                download={file.name}
                className="flex min-h-7 items-center gap-1.5 underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground touch:min-h-10"
              >
                <Paperclip className="size-3 shrink-0" aria-hidden />
                <span className="min-w-0 truncate">{visibleText(file.name)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
