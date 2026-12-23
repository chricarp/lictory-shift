/** The exact thing a request asks to do, as a person reads it. Never shortened: a decision is about all of it. */
export function requestedAction(action: unknown): string | null {
  if (action == null) return null;
  if (typeof action === "string") return action;
  const { kind, request, command, cwd, ...rest } = action as Record<string, unknown>;
  if (!Object.keys(rest).length) {
    if (
      typeof kind === "string" &&
      typeof request === "string" &&
      command === undefined &&
      cwd === undefined
    )
      return request;
    if (
      typeof command === "string" &&
      typeof cwd === "string" &&
      kind === undefined &&
      request === undefined
    )
      return `${command}\n\nDirectory: ${cwd}`;
  }
  return JSON.stringify(action, null, 2);
}

/** The engine's own name for allowing something until its session ends, which here is the job. */
export const FOR_JOB = "acceptForSession";
