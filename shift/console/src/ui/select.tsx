import { Select as Base } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { buttonClass } from "./button.tsx";

export type Option<T extends string = string> = {
  value: T;
  label: string;
  note?: string;
  icon?: ReactNode;
  disabled?: boolean;
};

/** One of a list. `look`: a form field, or a compact pill for toolbars and the job composer. */
export function Select<T extends string>({
  label,
  value,
  onChange,
  options,
  look = "field",
  placeholder = "Choose",
  icon,
  id,
  invalid,
  describedBy,
  disabled,
}: {
  /** Names it for assistive technology. In a `Field` the label is the field's own. */
  label?: string;
  value: T | null;
  onChange: (value: T) => void;
  options: readonly Option<T>[];
  look?: "field" | "pill" | "quiet";
  placeholder?: string;
  icon?: ReactNode;
  id?: string;
  invalid?: boolean;
  describedBy?: string;
  disabled?: boolean;
}) {
  const chosen = options.find((o) => o.value === value);
  return (
    <Base.Root
      items={options.map(({ value: v, label: l }) => ({ value: v, label: l }))}
      value={value}
      onValueChange={(next) => next !== null && onChange(next as T)}
      disabled={disabled ?? false}
    >
      <Base.Trigger
        id={id}
        aria-label={label && (chosen ? `${label}: ${chosen.label}` : label)}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        className={
          look === "field"
            ? "field flex h-9 items-center gap-2 text-left touch:h-10 touch:text-[0.8125rem]!"
            : buttonClass(look === "pill" ? "secondary" : "ghost", "sm", "max-w-52 min-w-0 px-2.5")
        }
      >
        {chosen?.icon ?? icon}
        <span className={cn("min-w-0 flex-1 truncate", !chosen && "text-muted-foreground")}>
          {chosen?.label ?? placeholder}
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </Base.Trigger>
      <Base.Portal>
        <Base.Positioner
          className="z-50"
          sideOffset={5}
          collisionPadding={8}
          align="start"
          alignItemWithTrigger={false}
        >
          <Base.Popup className="popup max-h-[min(var(--available-height),22rem)] min-w-[max(var(--anchor-width),11rem)] max-w-88 overflow-y-auto p-1">
            {options.map((option) => (
              <Base.Item
                key={option.value}
                value={option.value}
                disabled={option.disabled ?? false}
                className="popup-item"
              >
                {option.icon}
                <span className="min-w-0 flex-1">
                  <Base.ItemText className="block truncate">{option.label}</Base.ItemText>
                  {option.note && (
                    <span className="block text-xs leading-4 text-muted-foreground">
                      {option.note}
                    </span>
                  )}
                </span>
                <Base.ItemIndicator>
                  <Check className="size-3.5" aria-hidden />
                </Base.ItemIndicator>
              </Base.Item>
            ))}
            {!options.length && (
              <p className="px-2 py-1.5 text-muted-foreground">Nothing to choose</p>
            )}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
