import { z } from "zod";
import { startJobInput } from "./api.ts";

export const triggerInput = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/),
  template: z.string().trim().min(1).max(8000),
  profileId: z.string().min(1),
  enabled: z.boolean().default(true),
  secretEnv: z.string().regex(/^[A-Z_][A-Z_0-9]{0,99}$/),
});
export const batchInput = z.object({
  projectId: z.string(),
  tasks: z
    .array(
      startJobInput.omit({ projectId: true, interactive: true, alsoProfileIds: true }).extend({
        /** One-based index of an earlier task. */
        after: z.number().int().positive().optional(),
      }),
    )
    .min(1)
    .max(100),
  limitMicroUsd: z.number().int().positive().optional(),
  endAt: z.iso.datetime({ offset: true }).optional(),
});

// Zod strips unknown fields by default, including in nested objects and unions.
export function fieldProblem(raw: unknown, value: unknown, path = ""): string | undefined {
  if (typeof raw === "string" && raw.includes("\0")) return `Remove the NUL character in ${path}.`;
  if (!raw || typeof raw !== "object" || !value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(raw)) {
    if (key.includes("\0")) return "Remove the NUL character in the field name.";
    const field = path ? path + "." + key : key;
    if (!Object.hasOwn(value, key)) return "Unknown field " + field;
    const problem = fieldProblem(item, (value as Record<string, unknown>)[key], field);
    if (problem) return problem;
  }
}
