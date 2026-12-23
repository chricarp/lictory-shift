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

/** The engine's own name for allowing something until its session ends. */
export const FOR_JOB = "acceptForSession";

/** OpenCode 2 names saved patterns here. A generic offer, a whole tool or an ambiguous list is no rule. */
export function sessionRule(options: readonly { id: string; label: string }[]) {
  const grants = options.filter((o) => o.id === FOR_JOB);
  if (grants.length !== 1) return null;
  const rule = /^Allow ([^,\p{C}]+) this session$/u.exec(grants[0]!.label)?.[1];
  return rule && !rule.startsWith("every ") && /^[^*?\s]/.test(rule) && rule.trim() === rule
    ? rule
    : null;
}
