import type { PolicyFloor, ProjectPolicy } from "@lictory/shift-contracts";
import { plural } from "../lib/format.ts";

type Own = Pick<ProjectPolicy, "mergeBy" | "requiredChecks" | "protectedPaths" | "reviewAgentId">;

/** The merge rules only the project itself has. Lictory hears of the organization's alone. */
export function endingRules(own: Own, floor?: PolicyFloor): string[] {
  const only = (mine: string[], all: string[] = []) => mine.filter((one) => !all.includes(one));
  const checks = only(own.requiredChecks, floor?.requiredChecks);
  const paths = only(own.protectedPaths, floor?.protectedPaths);
  return [
    own.mergeBy === "second" && floor?.mergeBy !== "second" && "a second person",
    checks.length > 0 && `required checks (${checks.join(", ")})`,
    paths.length > 0 && plural(paths.length, "protected path"),
    own.reviewAgentId !== null && "the reviewing agent",
  ].filter((one) => one !== false);
}
