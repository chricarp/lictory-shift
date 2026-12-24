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

/** What a permission may be answered with. An engine also offers grants that outlive the one act: nobody can check how far they reach. */
export const decidesOnce = (option: string) =>
  ["accept", "allow", "decline", "cancel"].includes(option);
