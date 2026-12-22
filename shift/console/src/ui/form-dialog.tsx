import { useState, type FormEvent, type ReactNode } from "react";
import { messageOf } from "../lib/api.ts";
import { Button } from "./button.tsx";
import { Dialog, DialogActions } from "./dialog.tsx";

/** Runs a form's request once at a time. A refusal is shown and leaves everything as it was typed. */
export function useSubmit(run: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return {
    busy,
    problem,
    submit: async (event: FormEvent) => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      setProblem(null);
      try {
        await run();
      } catch (error) {
        setProblem(messageOf(error));
      } finally {
        setBusy(false);
      }
    },
  };
}

/** One small form in a dialog. `run` throws to keep it open; the caller closes it when it worked. */
export function FormDialog({
  title,
  action,
  run,
  onClose,
  children,
  width = "max-w-md",
  ready = true,
}: {
  title: string;
  action: string;
  run: () => Promise<unknown>;
  onClose: () => void;
  children: ReactNode;
  width?: string;
  ready?: boolean;
}) {
  const { submit, busy, problem } = useSubmit(run);
  return (
    <Dialog open onClose={onClose} title={title} width={width}>
      <form onSubmit={submit} className="space-y-4">
        {children}
        <DialogActions problem={problem}>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!ready}>
            {action}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
