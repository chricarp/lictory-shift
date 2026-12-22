import { LoaderCircle } from "lucide-react";
import { useState, type ComponentProps, type MouseEvent, type Ref } from "react";
import { cn } from "../lib/cn.ts";

type Variant = "primary" | "solid" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg" | "icon";
const variants: Record<Variant, string> = {
  /** The one main action of a screen or dialog. */
  primary:
    "bg-brand text-brand-foreground hover:bg-brand-hover shadow-[inset_0_1px_0_rgb(255_255_255/0.2),0_1px_2px_rgb(0_0_0/0.14)]",
  solid: "bg-ink text-ink-foreground hover:opacity-88",
  secondary: "bg-card text-foreground shadow-edge hover:bg-muted hover:shadow-edge-hover",
  ghost:
    "text-muted-foreground hover:bg-accent hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground",
  danger: "bg-destructive text-destructive-foreground hover:opacity-90",
};
const sizes: Record<Size, string> = {
  sm: "h-7 px-3 text-xs touch:h-9",
  md: "h-8 px-3.5 text-[13px] touch:h-10",
  lg: "h-10 px-5 text-sm",
  icon: "size-7 touch:size-10 [&_svg]:size-4",
};
export const buttonClass = (
  variant: Variant = "secondary",
  size: Size = "md",
  className?: string,
) =>
  cn(
    "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full font-medium whitespace-nowrap transition-[background-color,color,box-shadow,scale,opacity] duration-150 select-none active:not-disabled:not-aria-disabled:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-progress [&_svg]:size-3.5 [&_svg]:shrink-0",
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
