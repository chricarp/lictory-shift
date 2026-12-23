import { Search } from "lucide-react";
import { TextInput } from "./form.tsx";

/** Above this many a person looks for one by its name. */
export const MANY = 12;
export const Find = ({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) => (
  <div className="relative w-full sm:w-60">
    <Search
      className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      aria-hidden
    />
    <TextInput
      type="search"
      aria-label={label}
      placeholder={label}
      className="h-8 pl-8 touch:h-10"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  </div>
);
