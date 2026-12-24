import { Switch as Base } from "@base-ui/react/switch";
import { useBlocker } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useId, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { messageOf } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { Button } from "./button.tsx";
import { Confirm } from "./dialog.tsx";
import { Problem } from "./states.tsx";
import { toast } from "./toast.tsx";

export type Wiring = { id: string; describedBy?: string; invalid: boolean };
/** A labelled control with an optional hint and error, tied together for assistive technology. */
export function Field({
  label,
  hint,
  error,
  optional,
  className,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  optional?: boolean;
  className?: string;
  children: (wiring: Wiring) => ReactNode;
}) {
  const id = useId();
  const note = error ?? hint;
  return (
    <div className={cn("min-w-0", className)}>
      <label htmlFor={id} className="mb-1.5 flex items-baseline gap-1.5 text-xs font-medium">
        {label}
        {optional && <span className="font-normal text-muted-foreground">Optional</span>}
      </label>
      {children({ id, invalid: Boolean(error), ...(note && { describedBy: `${id}-note` }) })}
      {note && (
        <p
          id={`${id}-note`}
          className={cn(
            "mt-1.5 text-xs leading-4",
            error ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {note}
        </p>
      )}
    </div>
  );
}
const wired = ({ id, describedBy, invalid }: Wiring) => ({
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid || undefined,
});
export const TextInput = ({
  wiring,
  className,
  ...props
}: Omit<ComponentProps<"input">, "id"> & { wiring?: Wiring }) => (
  <input {...props} {...(wiring && wired(wiring))} className={cn("field h-9", className)} />
);
export const TextArea = ({
  wiring,
  className,
  rows = 3,
  ...props
}: Omit<ComponentProps<"textarea">, "id"> & { wiring?: Wiring }) => (
  <textarea
    {...props}
    {...(wiring && wired(wiring))}
    rows={rows}
    // Grows with its text, from the height it was given.
    style={{ minHeight: `${rows * 1.25 + 1.125}rem` }}
    className={cn(
      "field block field-sizing-content max-h-[60dvh] resize-y py-2 leading-5",
      className,
    )}
  />
);

/** A setting that is on or off. */
export function Toggle({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="text-[0.8125rem] font-medium">
          {label}
        </label>
        {hint && (
          <p id={`${id}-note`} className="text-xs leading-4 text-muted-foreground">
            {hint}
          </p>
        )}
      </div>
      <Base.Root
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled ?? false}
        aria-describedby={hint ? `${id}-note` : undefined}
        className="relative mt-0.5 h-5 w-9 shrink-0 rounded-full bg-input p-0.5 transition-colors data-checked:bg-ink data-disabled:opacity-50"
      >
        <Base.Thumb className="block size-4 rounded-full bg-white shadow-sm transition-transform data-checked:translate-x-4 dark:data-checked:bg-ink-foreground" />
      </Base.Root>
    </div>
  );
}

export const flip = <T,>(all: readonly T[], one: T, on: boolean) =>
  on ? [...all, one] : all.filter((x) => x !== one);
/** Any number of a short list. */
export function Checks<T extends string>({
  legend,
  options,
  chosen,
  onChange,
}: {
  legend: string;
  options: readonly { id: T; label: string }[];
  chosen: readonly T[];
  onChange: (id: T, on: boolean) => void;
}) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-xs font-medium">{legend}</legend>
      <div className="max-h-48 overflow-y-auto rounded-lg shadow-edge">
        {options.map((o) => (
          <label
            key={o.id}
            className="flex min-h-9 items-center gap-2.5 border-b px-3 last:border-0 hover:bg-muted"
          >
            <input
              type="checkbox"
              className="size-4 accent-(--ink)"
              checked={chosen.includes(o.id)}
              onChange={(e) => onChange(o.id, e.target.checked)}
            />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** What most people never change, folded behind what it says now. */
export function More({
  label,
  said,
  children,
}: {
  label: string;
  said: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        className="-mx-1.5 flex min-h-8 w-[calc(100%+0.75rem)] items-center gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-muted touch:min-h-11"
      >
        <ChevronRight
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
          aria-hidden
        />
        <span className="min-w-0 flex-1">
          <span className="font-medium">{label}</span>
          {!open && <span className="ml-2 text-xs text-muted-foreground">{said}</span>}
        </span>
      </button>
      {open && (
        <div id={id} className="space-y-4 pt-3">
          {children}
        </div>
      )}
    </div>
  );
}

/** A group of related settings, saved together. */
export function Panel({
  title,
  action,
  children,
  className,
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("overflow-hidden rounded-xl bg-card shadow-edge", className)}>
      {title && (
        <div className="flex min-h-11 flex-wrap items-center gap-2 border-b px-4 py-1.5">
          <h2 className="max-w-full flex-auto truncate text-[0.8125rem] font-semibold">{title}</h2>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

/** Asks before a page with unsaved changes is left. */
function Leaving() {
  const { status, proceed, reset } = useBlocker({
    shouldBlockFn: ({ current, next }) => current.pathname !== next.pathname,
    withResolver: true,
  });
  return (
    <Confirm
      open={status === "blocked"}
      onClose={() => reset?.()}
      title="Discard your changes?"
      action="Discard"
      run={async () => proceed?.()}
    />
  );
}

/**
 * A form over one value: edits stay until saved or undone, and a refused save keeps them and says
 * why. A newer value from the server replaces the form only while nothing was edited.
 */
export function SettingsForm<T>({
  value,
  save,
  readOnly = false,
  children,
}: {
  value: T;
  save: (draft: T) => Promise<unknown>;
  readOnly?: boolean;
  children: (draft: T, change: (patch: Partial<T>) => void) => ReactNode;
}) {
  const [draft, setDraft] = useState<T | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const now = draft ?? value;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(value);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setProblem(null);
    try {
      await save(now);
      setDraft(null);
      toast("Saved");
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-5">
      <fieldset disabled={readOnly} className="min-w-0 space-y-5">
        {children(now, (patch) => setDraft({ ...now, ...patch }))}
      </fieldset>
      {problem && <Problem>{problem}</Problem>}
      {dirty && <Leaving />}
      {dirty && (
        <div
          data-unsaved
          className="appear sticky bottom-0 z-10 flex items-center gap-2 rounded-t-xl bg-popover py-1.5 pr-1.5 pl-4 shadow-panel max-md:bottom-16 max-md:rounded-xl"
        >
          <span className="min-w-0 flex-1 truncate text-muted-foreground">Unsaved changes</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDraft(null);
              setProblem(null);
            }}
          >
            Undo
          </Button>
          <Button type="submit" variant="primary" size="sm" busy={busy}>
            Save
          </Button>
        </div>
      )}
    </form>
  );
}
/** A list written one entry per line. */
export const lines = (text: string) => [
  ...new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  ),
];

/** A number of days. */
export const Days = ({
  label,
  hint,
  max,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) => (
  <Field label={label} hint={hint}>
    {(wiring) => (
      <div className="flex items-center gap-2">
        <TextInput
          wiring={wiring}
          type="number"
          inputMode="numeric"
          required
          min={1}
          max={max}
          className="w-24!"
          value={Number.isNaN(value) ? "" : value}
          onChange={(e) => onChange(e.target.valueAsNumber)}
        />
        days
      </div>
    )}
  </Field>
);
