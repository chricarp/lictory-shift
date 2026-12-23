import { listPrice } from "@lictory/shift-contracts/prices";
import type { ModelEntry, ModelPrice, ModelProvider } from "@lictory/shift-contracts/profiles";
import { useState } from "react";
import { Failure } from "../lib/api.ts";

/** A credential as it was typed, and what for. */
export type Typed = { target: string; value: string };
/** It is only ever for what it was typed for: another provider or address starts empty. */
export const typedFor = (typed: Typed | null, target: string) =>
  typed?.target === target ? typed.value : "";
export function useCredential(target: string) {
  const [typed, setTyped] = useState<Typed | null>(null);
  return [typedFor(typed, target), (value: string) => setTyped({ target, value })] as const;
}

/** A model as it is typed: prices in dollars per million tokens. */
export type ModelDraft = {
  id: string;
  input: string;
  cached: string;
  output: string;
  /** What the form does not show and must not lose. */
  entry: ModelEntry;
};

const dollars = (micro: number | undefined) => (micro === undefined ? "" : String(micro / 1e6));
export const draftOf = (entry: ModelEntry): ModelDraft => ({
  id: entry.id,
  input: dollars(entry.price?.input),
  cached: dollars(entry.price?.cachedInput),
  output: dollars(entry.price?.output),
  entry,
});
/** What counts while nothing is typed: the vendor's own price. A typed price counts alone. */
export function listed(provider: ModelProvider, draft: ModelDraft) {
  const typed = draft.input || draft.cached || draft.output;
  const price = typed ? undefined : (listPrice(provider, draft.id) ?? undefined);
  return {
    input: dollars(price?.input),
    cached: dollars(price?.cachedInput),
    output: dollars(price?.output),
  };
}
/** “Anthropic”, then “Anthropic 2”. */
export function freeName(base: string, taken: readonly string[]): string {
  let name = base;
  for (let n = 2; taken.includes(name); n++) name = `${base} ${n}`;
  return name;
}
export const microUsd = (text: string) => Math.round(Number(text) * 1e6);

/** Nothing typed is an unknown price, never a free one. Half a price is a mistake. */
export const halfPriced = (d: ModelDraft) =>
  [d.input, d.cached, d.output].some(Boolean) && !(d.input && d.output);

export function entryOf({ input, cached, output, entry }: ModelDraft): ModelEntry {
  const { price, ...rest } = entry;
  if (!input || !output) return rest;
  const { cachedInput: _, ...kept } = price ?? ({} as Partial<ModelPrice>);
  return {
    ...rest,
    price: {
      ...kept,
      input: microUsd(input),
      output: microUsd(output),
      ...(cached && { cachedInput: microUsd(cached) }),
    },
  };
}

/** Coding tool options written one per line as id=value. True and false are on and off. */
export const optionsText = (options: Readonly<Record<string, string | boolean>>) =>
  Object.entries(options)
    .map(([id, value]) => `${id}=${value}`)
    .join("\n");
export function optionsOf(text: string): Record<string, string | boolean> {
  const options: Record<string, string | boolean> = {};
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (!line) continue;
    const at = line.indexOf("=");
    if (at < 1) throw new Failure("invalid", `Write “${line}” as option=value.`);
    const value = line.slice(at + 1).trim();
    options[line.slice(0, at).trim()] = value === "true" ? true : value === "false" ? false : value;
  }
  return options;
}
