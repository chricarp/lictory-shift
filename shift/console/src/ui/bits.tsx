import { Tooltip as Base } from "@base-ui/react/tooltip";
import { Check, Copy } from "lucide-react";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { ago, fullTime, initials } from "../lib/format.ts";
import type { Tone } from "../lib/labels.ts";
import { modKey } from "../lib/keys.ts";
import { createStore, useStore } from "../lib/store.ts";
import { IconButton } from "./button.tsx";
import { toast } from "./toast.tsx";

const toneVariable: Record<Exclude<Tone, "neutral">, string> = {
  info: "[--tone:var(--ring)]",
  attention: "[--tone:var(--warning)]",
  success: "[--tone:var(--success)]",
  danger: "[--tone:var(--destructive)]",
  merged: "[--tone:var(--merged)]",
};
/** A state: the label names it, color and icon only repeat it. */
export const Chip = ({
  tone = "neutral",
  icon,
  children,
  className,
}: {
  tone?: Tone;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
}) => (
  <span
    className={cn(
      "inline-flex h-5 max-w-full shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs leading-none font-medium whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0",
      tone === "neutral"
        ? "bg-muted text-muted-foreground shadow-edge"
        : `tone ${toneVariable[tone]}`,
      className,
    )}
  >
    {icon}
    <span className="min-w-0 truncate">{children}</span>
  </span>
);

const palette = [
  "#3b5bdb",
  "#0b7285",
  "#087f5b",
  "#c2255c",
  "#7048e8",
  "#c2410c",
  "#862e9c",
  "#5f6b7a",
];
function colorOf(key: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  return palette[(h >>> 0) % palette.length]!;
}
export const Avatar = ({
  name,
  size = "sm",
}: {
  /** Also picks the color: a transcript knows people by name alone. */
  name: string;
  size?: "sm" | "md";
}) => (
  <span
    role="img"
    aria-label={name}
    title={name}
    style={{ background: colorOf(name) }}
    data-initials={initials(name)}
    className={cn(
      "inline-grid shrink-0 place-items-center rounded-full font-semibold text-white before:content-[attr(data-initials)]",
      size === "sm" ? "size-5 text-[9px]" : "size-6 text-[10px]",
    )}
  />
);

const minute = createStore(0);
setInterval(() => minute.set((n) => n + 1), 30_000);
/** How long ago, kept current; the exact time on hover and for assistive technology. */
export function Time({ at, className }: { at: string; className?: string }) {
  useStore(minute);
  const short = ago(at);
  return (
    <time
      dateTime={at}
      title={fullTime(at)}
      className={cn("whitespace-nowrap text-muted-foreground tabular-nums", className)}
    >
      {short}
    </time>
  );
}
/** Counts up while `until` is null. */
export function useNow(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [active, ms]);
  return now;
}

export const Kbd = ({ keys }: { keys: string }) => (
  <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] bg-card px-1 font-sans text-[11px] font-medium text-muted-foreground shadow-edge">
    {keys.replace("mod", modKey).replaceAll("+", " ")}
  </kbd>
);

export const Tooltip = ({ label, children }: { label: ReactNode; children: ReactElement }) => (
  <Base.Root>
    <Base.Trigger render={children} />
    <Base.Portal>
      <Base.Positioner className="z-60" sideOffset={6} collisionPadding={8}>
        <Base.Popup className="popup max-w-72 rounded-md px-2 py-1 text-xs leading-4">
          {label}
        </Base.Popup>
      </Base.Positioner>
    </Base.Portal>
  </Base.Root>
);

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      label={copied ? "Copied" : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          toast("The browser did not allow copying. Select the text and copy it.", true);
        }
      }}
    >
      {copied ? <Check className="text-success" aria-hidden /> : <Copy aria-hidden />}
    </IconButton>
  );
}

/** One of a few views, all visible. */
export function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string; icon?: ReactNode }[];
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-full bg-muted p-0.5">
      {options.map((option, i) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
              if (!step) return;
              event.preventDefault();
              const next = (i + step + options.length) % options.length;
              onChange(options[next]!.value);
              (event.currentTarget.parentElement!.children[next] as HTMLElement).focus();
            }}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-full px-3 text-xs font-medium touch:h-9 [&_svg]:size-3.5",
              checked
                ? "bg-card text-foreground shadow-edge inset-ring inset-ring-input/50"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.icon}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
