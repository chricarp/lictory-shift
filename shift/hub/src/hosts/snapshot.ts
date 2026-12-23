import type { Context, Snapshot } from "../domain/changes.ts";
import { ShiftError } from "../domain/core.ts";
import type { Host } from "./port.ts";

type Known = {
  p: Pick<Context["p"], "policy">;
  j: Pick<Context["j"], "branch" | "baseBranch"> & Partial<Pick<Context["j"], "sourceLabel">>;
  c: Pick<Context["c"], "headSha" | "pull" | "observedAt">;
};
/** Everything a host proves about a pull request, for one commit. */
export async function snapshot(host: Host, { p, j, c }: Known, number: number): Promise<Snapshot> {
  // People may have changed where theirs merges.
  const read = () => host.read(number, j.branch, c.pull ? null : j.baseBranch);
  const pull = await read();
  if (pull.state !== "open") return { pull, proof: [], files: [], diff: null };
  const { headSha } = pull;
  const pushed = headSha !== c.headSha;
  // Right after a push a host still shows the commit before, with its checks.
  if ((pushed || c.pull) && (await host.head(j.branch)) !== headSha)
    throw new ShiftError("conflict", "The code host is still taking in the last push.");
  const [comparison, checks, authors] = await Promise.all([
    host.compare(number, headSha, !!p.policy.reviewAgentId),
    host.checks(headSha),
    c.pull && (pushed || !c.observedAt) ? host.authors(number) : null,
  ]);
  const reviews = await host.reviews(number, headSha, !!c.pull);
  const label = c.pull && j.sourceLabel;
  const on = { number, pull: true };
  const applied =
    label &&
    p.policy.intake.enabled &&
    p.policy.intake.labels.includes(label) &&
    (await host.openLabels(on)).includes(label) &&
    (await host.labeler(on, label));
  const authorized = !label || (!!applied && (await host.canWrite(applied.user)));
  const latest = await read();
  if (
    latest.headSha !== headSha ||
    latest.state !== pull.state ||
    latest.base !== pull.base ||
    latest.baseSha !== pull.baseSha
  )
    throw new ShiftError("conflict", "The pull request changed during refresh. Check it again.");
  return {
    pull: latest,
    proof: [...checks, ...reviews],
    ...comparison,
    authorized,
    ...(applied && { labeledAt: new Date(applied.at) }),
    ...(applied
      ? {
          authors: {
            emails: authors?.emails ?? [],
            accounts: [...(authors?.accounts ?? []), applied.account ?? "unknown"],
          },
        }
      : authors && { authors }),
  };
}
