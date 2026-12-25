import type { ModelEntry, ModelPrice, ModelProvider } from "./profiles.ts";

/**
 * What the vendors charge for their own endpoints: standard tier, global region, dollars per million
 * tokens. Read on `date` from the pages below. Check all three before every release.
 *
 * Cloud resellers are not here: they add regional premiums and discounts of their own.
 */
export const priceList = {
  date: "2026-12-25",
  sources: {
    anthropic: "https://platform.claude.com/docs/en/about-claude/pricing",
    openai: "https://developers.openai.com/api/docs/pricing",
    google: "https://ai.google.dev/gemini-api/docs/pricing",
  },
} as const;

type Row = readonly [input: number, cached: number, output: number];
type Listed = {
  now: Row;
  /** For a whole call whose input is longer than this many tokens. */
  long?: readonly [above: number, ...Row];
  /** A price the vendor has announced, from this UTC day on. */
  next?: readonly [from: string, ...Row];
};
const openaiLong = 272_000;

/** Best first: a new connection takes the first one its provider offers as its agent's model. */
const listed: Partial<Record<ModelProvider, Record<string, Listed>>> = {
  anthropic: {
    "claude-opus-5-6": { now: [4, 0.2, 20] },
    "claude-opus-5-5": { now: [4, 0.2, 20] },
    "claude-sonnet-5-6": { now: [2, 0.1, 10] },
    "claude-sonnet-5-5": { now: [2, 0.1, 10] },
    "claude-fable-5-2": { now: [8, 0.2, 40] },
    "claude-fable-5-1": { now: [10, 0.25, 50] },
    "claude-fable-5": { now: [10, 1, 50] },
    "claude-opus-5": { now: [5, 0.5, 25] },
    "claude-sonnet-5": { now: [2, 0.2, 10] },
    "claude-haiku-5-5": { now: [0.1, 0.01, 0.5], long: [100_000, 0.5, 0.05, 2.5] },
    "claude-opus-4-8": { now: [5, 0.5, 25] },
    "claude-opus-4-7": { now: [5, 0.5, 25] },
    "claude-opus-4-6": { now: [5, 0.5, 25] },
    "claude-opus-4-5": { now: [5, 0.5, 25] },
    "claude-sonnet-4-6": { now: [3, 0.3, 15] },
    "claude-haiku-4-5": { now: [1, 0.1, 5] },
  },
  openai: {
    "gpt-6.2-sol": { now: [2, 0.1, 10], long: [openaiLong, 4, 0.2, 15] },
    "gpt-6.1-sol": { now: [2, 0.1, 10], long: [openaiLong, 4, 0.2, 15] },
    "gpt-6-sol": { now: [2, 0.2, 10], long: [openaiLong, 4, 0.4, 15] },
    "gpt-6.3-astra": { now: [8, 0.4, 40], long: [openaiLong, 16, 0.8, 60] },
    "gpt-6.2-astra": { now: [8, 0.4, 40], long: [openaiLong, 16, 0.8, 60] },
    "gpt-6-astra": { now: [10, 1, 50], long: [openaiLong, 20, 2, 75] },
    "gpt-6.1-terra": { now: [1, 0.05, 5], long: [openaiLong, 2, 0.1, 7.5] },
    "gpt-6-luna": { now: [0.1, 0.01, 0.5], long: [openaiLong, 0.2, 0.02, 0.75] },
    "gpt-5.6-sol": { now: [5, 0.5, 30], long: [openaiLong, 10, 1, 45] },
    "gpt-5.6-terra": { now: [2, 0.2, 12], long: [openaiLong, 4, 0.4, 18] },
    "gpt-5.6-luna": { now: [0.2, 0.02, 1.2], long: [openaiLong, 0.4, 0.04, 1.8] },
    "gpt-5.5": { now: [5, 0.5, 30], long: [openaiLong, 10, 1, 45] },
    "gpt-5.4": { now: [2.5, 0.25, 15], long: [openaiLong, 5, 0.5, 22.5] },
    "gpt-5.4-mini": { now: [0.75, 0.075, 4.5] },
  },
  google: {
    "gemini-4-neon": { now: [3, 0.15, 15] },
    "gemini-4-carbon": { now: [4, 0.2, 20] },
    "gemini-4-hydrogen": { now: [1.5, 0.075, 7.5] },
    "gemini-helium": { now: [1.5, 0.075, 7.5] },
    "gemini-3.8-flash": { now: [0.75, 0.075, 3.75], next: ["2027-01-01", 1.5, 0.15, 7.5] },
    "gemini-3.6-flash": { now: [0.75, 0.075, 3.75], next: ["2027-01-01", 1.5, 0.15, 7.5] },
    "gemini-3.5-flash-lite": { now: [0.3, 0.03, 2.5] },
    "gemini-3.1-pro-preview": { now: [2, 0.2, 12], long: [200_000, 4, 0.4, 18] },
    "gemini-3.1-flash-lite": { now: [0.25, 0.025, 1.5] },
    "gemini-3-flash-preview": { now: [0.5, 0.05, 3] },
  },
};

/** A pinned version, such as claude-haiku-4-5-20251001 or gpt-6.2-sol-2026-11-12, costs the same. */
const unpinned = (model: string) => model.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
const micro = ([input, cachedInput, output]: Row) => ({
  input: Math.round(input * 1e6),
  cachedInput: Math.round(cachedInput * 1e6),
  output: Math.round(output * 1e6),
});

/** The vendor's list price. Undefined is unknown, never free. */
export function listPrice(
  provider: ModelProvider,
  model: string,
  at = new Date(),
): ModelPrice | undefined {
  const models = listed[provider];
  const found = models && Object.hasOwn(models, unpinned(model)) && models[unpinned(model)];
  if (!found) return undefined;
  const { now, long, next } = found;
  if (next && at.toISOString().slice(0, 10) >= next[0]) return micro([next[1], next[2], next[3]]);
  return {
    ...micro(now),
    ...(long && { longContext: { above: long[0], ...micro([long[1], long[2], long[3]]) } }),
  };
}
/** What was entered for a model of this connection, or else the vendor's list price. */
export const priceOf = (
  { provider, models }: { provider: ModelProvider; models: readonly ModelEntry[] },
  model: string,
): ModelPrice | undefined =>
  models.find((m) => m.id === model)?.price ?? listPrice(provider, model);

/** The same name for one model, however a reseller writes it: `global.anthropic.claude-…-v1:0`. */
const family = (model: string) =>
  unpinned(
    model
      .toLowerCase()
      .match(/(?:claude|gpt|gemini)-.*$/)?.[0]
      .replace(/(?:-v\d+)?(?::\w+)?$/, "") ?? "",
  ).replaceAll(".", "-");
const order = Object.values(listed).map((models) => Object.keys(models).map(family));
/** Where a model stands among its vendor's, 0 for the best. Null: not one of theirs we know. */
export function rank(model: string): number | null {
  for (const models of order) {
    const at = models.indexOf(family(model));
    if (at >= 0) return at;
  }
  return null;
}
