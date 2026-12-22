import { Menu as Base } from "@base-ui/react/menu";
import { Check } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { cn } from "../lib/cn.ts";

export function Menu({
  trigger,
  children,
  align = "end",
  side = "bottom",
}: {
  trigger: ReactElement;
  children: ReactNode;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "right";
}) {
  return (
    <Base.Root>
      <Base.Trigger render={trigger} />
      <Base.Portal>
        <Base.Positioner
          className="z-50"
          align={align}
          side={side}
          sideOffset={5}
          collisionPadding={8}
        >
          <Base.Popup className="popup max-h-(--available-height) min-w-44 max-w-80 overflow-y-auto p-1">
            {children}
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}
export const MenuItem = ({
  icon,
  danger,
  children,
  onSelect,
  disabled,
}: {
  icon?: ReactNode;
  danger?: boolean;
  children: ReactNode;
  onSelect: () => unknown;
  disabled?: boolean;
}) => (
  <Base.Item
    className={cn("popup-item", danger && "text-destructive [&>svg]:text-destructive")}
    onClick={() => void onSelect()}
    {...(disabled && { disabled })}
  >
    {icon}
    <span className="min-w-0 flex-1 truncate">{children}</span>
  </Base.Item>
);
export const MenuLink = ({
  render,
  icon,
  children,
}: {
  render: ReactElement;
  icon?: ReactNode;
  children: ReactNode;
}) => (
  <Base.LinkItem render={render} closeOnClick className="popup-item">
    {icon}
    <span className="min-w-0 flex-1 truncate">{children}</span>
  </Base.LinkItem>
);
export const MenuChoice = <T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string; icon?: ReactNode }[];
  label: string;
}) => (
  <Base.RadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
    <Base.Group>
      <Base.GroupLabel className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
        {label}
      </Base.GroupLabel>
      {options.map((option) => (
        <Base.RadioItem key={option.value} value={option.value} closeOnClick className="popup-item">
          {option.icon}
          <span className="min-w-0 flex-1 truncate">{option.label}</span>
          <Base.RadioItemIndicator>
            <Check className="size-3.5" aria-hidden />
          </Base.RadioItemIndicator>
        </Base.RadioItem>
      ))}
    </Base.Group>
  </Base.RadioGroup>
);
export const MenuLine = () => <Base.Separator className="mx-1 my-1 h-px bg-border" />;
