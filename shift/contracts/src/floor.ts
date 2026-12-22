import { z } from "zod";
import { hostRule, REGISTRIES, registries } from "./network.ts";
import { projectPolicy, type ProjectPolicy } from "./projects.ts";

/** What every project of the organization keeps to. A project can be stricter, never weaker. */
export const policyFloor = z.object({
  requireHumanReview: z.boolean().default(false),
  fourEyes: z.boolean().default(false),
  requiredChecks: projectPolicy.shape.requiredChecks,
  protectedPaths: z.array(z.string().min(1).max(300)).max(50).default([]),
  /** The only hosts jobs may reach. Null: each project decides. */
  allowedHosts: z.array(hostRule).max(200).nullable().default(null),
  /** The only model connections projects may use. Null: every connection of the organization. */
  modelConnections: z.array(z.string().max(128)).max(200).nullable().default(null),
  /** Whether projects may let people use their own subscriptions and keys. Null: until sign-on is enforced. */
  personalConnections: z.boolean().nullable().default(null),
});
export type PolicyFloor = z.infer<typeof policyFloor>;

const parts = (rule: string) => {
  const [, name, port] = rule.match(/^(\[.*\]|.*?)(?::(\d+))?$/s)!;
  return { name: name!, port };
};
/** Whether everything `inner` lets through, `outer` lets through too. */
function covers(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  if (inner === REGISTRIES) return false;
  const a = parts(inner);
  if (outer === REGISTRIES) return (registries as readonly string[]).includes(a.name);
  const b = parts(outer);
  if (b.port && b.port !== a.port) return false;
  return a.name === b.name || (b.name.startsWith("*.") && a.name.endsWith(b.name.slice(1)));
}
const both = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
/** The narrower of two lists where null means no limit. */
function within(
  a: readonly string[] | null,
  b: readonly string[] | null,
  covered: (outer: string, inner: string) => boolean = (outer, inner) => outer === inner,
): string[] | null {
  if (!a || !b) return a ? [...a] : b && [...b];
  return both(
    a.filter((rule) => b.some((other) => covered(other, rule))),
    b.filter((rule) => a.some((other) => covered(other, rule))),
  );
}

/** The policy a project really runs under: its own, held up to the organization's floor. */
export function applyFloor(policy: ProjectPolicy, floor: PolicyFloor): ProjectPolicy {
  return {
    ...policy,
    requireHumanReview: policy.requireHumanReview || floor.requireHumanReview,
    ...(floor.fourEyes && { fourEyes: true }),
    requiredChecks: both(floor.requiredChecks, policy.requiredChecks),
    protectedPaths: both(floor.protectedPaths, policy.protectedPaths),
    allowedHosts: within(policy.allowedHosts, floor.allowedHosts, covers),
    // Policies saved before these fields existed have neither.
    modelConnections: within(policy.modelConnections ?? null, floor.modelConnections),
    personalConnections: !!policy.personalConnections && floor.personalConnections !== false,
  };
}

/** Whether code of a project under this policy may go through this connection. */
export function connectionAllowed(
  policy: ProjectPolicy,
  connection: { id: string; credentialKind: string } | null,
): boolean {
  if (connection?.credentialKind === "person") return policy.personalConnections;
  return (
    !policy.modelConnections ||
    (connection !== null && policy.modelConnections.includes(connection.id))
  );
}
