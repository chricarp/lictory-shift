import { z } from "zod";

export const triggerInput = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/),
  template: z.string().trim().min(1).max(8000),
  profileId: z.string().min(1),
  enabled: z.boolean().default(true),
  secretEnv: z.string().regex(/^[A-Z_][A-Z_0-9]{0,99}$/),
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
