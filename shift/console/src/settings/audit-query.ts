export type AuditFilter = {
  actor?: string | undefined;
  action?: string | undefined;
  target?: string | undefined;
  outcome?: "refused" | "failed" | undefined;
  /** Days as the person means them, `2026-12-22` in their own time zone, both included. */
  from?: string | undefined;
  to?: string | undefined;
};
const day = (value: string | undefined, end: boolean) => {
  if (!value) return undefined;
  const at = new Date(`${value}T00:00:00`);
  if (Number.isNaN(at.getTime())) return undefined;
  if (end) {
    at.setDate(at.getDate() + 1);
    at.setMilliseconds(-1);
  }
  return at.toISOString();
};
/** The filter as the API takes it, without what is empty. */
export function auditQuery(filter: AuditFilter): Record<string, string> {
  const all = {
    actor: filter.actor,
    action: filter.action?.trim(),
    target: filter.target,
    outcome: filter.outcome,
    from: day(filter.from, false),
    to: day(filter.to, true),
  };
  return Object.fromEntries(
    Object.entries(all).filter((e): e is [string, string] => Boolean(e[1])),
  );
}
