import { LoaderCircle } from "lucide-react";
import { useState, type ComponentProps, type MouseEvent, type Ref } from "react";
import { cn } from "../lib/cn.ts";

type Variant = "primary" | "decide" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg" | "icon";
const variants: Record<Variant, string> = {
  /** The main action of a screen or dialog. */
  primary:
    "bg-ink text-ink-foreground hover:not-disabled:opacity-88 disabled:bg-muted disabled:text-muted-foreground",
  /** The lamp: only for what a person decides. */
  decide:
    "bg-brand text-brand-foreground hover:bg-brand-hover disabled:bg-muted disabled:text-muted-foreground",
  secondary:
    "bg-card text-foreground shadow-edge hover:bg-muted hover:shadow-edge-hover disabled:opacity-50",
  ghost:
    "text-muted-foreground hover:bg-accent hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground disabled:opacity-50",
  danger:
    "bg-destructive text-destructive-foreground hover:not-disabled:opacity-90 disabled:bg-muted disabled:text-muted-foreground",
};
const sizes: Record<Size, string> = {
  sm: "h-7 px-2.5 text-xs touch:h-10",
  md: "h-8 px-3 text-[0.8125rem] touch:h-11",
  lg: "h-10 px-4 text-sm touch:h-11",
  icon: "size-7 touch:size-10 [&_svg]:size-4",
};
export const buttonClass = (
  variant: Variant = "secondary",
  size: Size = "md",
  className?: string,
) =>
  cn(
    "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg font-medium whitespace-nowrap transition-[background-color,color,box-shadow,scale,opacity] duration-150 select-none active:not-disabled:not-aria-disabled:scale-[0.97] disabled:cursor-not-allowed aria-disabled:cursor-progress [&_svg]:size-3.5 [&_svg]:shrink-0",
    variants[variant],
    sizes[size],
    className,
  );

export type ButtonProps = Omit<ComponentProps<"button">, "onClick"> & {
  variant?: Variant;
  size?: Size;
  /** Returning a promise keeps the button busy, and in focus, until it settles. */
  onClick?: (event: MouseEvent<HTMLButtonElement>) => unknown;
  busy?: boolean;
  ref?: Ref<HTMLButtonElement>;
};
export function Button({
  variant,
  size,
  className,
  onClick,
  busy = false,
  children,
  type = "button",
  ...props
}: ButtonProps) {
  const [running, setRunning] = useState(false);
  const pending = busy || running;
  return (
    <button
      {...props}
      type={type}
      aria-disabled={pending || undefined}
      aria-busy={pending || undefined}
      className={buttonClass(variant, size, className)}
      onClick={(event) => {
        if (pending) return event.preventDefault();
        const result = onClick?.(event);
        if (result instanceof Promise) {
          setRunning(true);
          void result.finally(() => setRunning(false));
        }
      }}
    >
      {pending ? (
        <span className="relative inline-flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 opacity-0">{children}</span>
          <LoaderCircle className="absolute inset-0 m-auto animate-spin" aria-hidden />
        </span>
      ) : (
        children
      )}
    </button>
  );
}
export const IconButton = ({ label, ...props }: ButtonProps & { label: string }) => (
  <Button variant="ghost" size="icon" title={label} aria-label={label} {...props} />
);
