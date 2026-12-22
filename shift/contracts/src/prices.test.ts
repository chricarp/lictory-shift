import { expect, test } from "vitest";
import { listPrice, priceOf, rank } from "./prices.ts";

const day = (text: string) => new Date(`${text}T12:00:00Z`);

test("a pinned version costs what its model costs, another provider's or an unknown one is unknown", () => {
  const haiku = listPrice("anthropic", "claude-haiku-4-5-20251001");
  expect(haiku).toEqual({ input: 1_000_000, cachedInput: 100_000, output: 5_000_000 });
  expect(listPrice("bedrock", "claude-haiku-4-5")).toBeUndefined();
  expect(listPrice("anthropic", "claude-next")).toBeUndefined();
  expect(listPrice("anthropic", "constructor")).toBeUndefined();
});
test("a long call has the vendor's long price", () => {
  expect(listPrice("openai", "gpt-6.2-sol")!.longContext).toEqual({
    above: 272_000,
    input: 4_000_000,
    cachedInput: 200_000,
    output: 15_000_000,
  });
  expect(listPrice("anthropic", "claude-opus-5-6")!.longContext).toBeUndefined();
});
test("an announced price holds from its day on", () => {
  expect(listPrice("google", "gemini-3.8-flash", day("2026-12-31"))!.input).toBe(750_000);
  expect(listPrice("google", "gemini-3.8-flash", day("2027-01-01"))!.input).toBe(1_500_000);
});
test("an entered price goes before the list", () => {
  const price = { input: 1, output: 2 };
  const models = [{ id: "claude-opus-5-6", price }, { id: "claude-sonnet-5-6" }];
  expect(priceOf({ provider: "anthropic", models }, "claude-opus-5-6")).toBe(price);
  expect(priceOf({ provider: "anthropic", models }, "claude-sonnet-5-6")!.input).toBe(2_000_000);
});
test("knows a model by whatever name a reseller gives it", () => {
  const opus = rank("claude-opus-5-6");
  for (const name of ["anthropic/claude-opus-5.6", "global.anthropic.claude-opus-5-6-v1:0"])
    expect(rank(name)).toBe(opus);
  expect(rank("us.anthropic.claude-opus-4-5-20251101-v1:0")).toBe(rank("claude-opus-4-5"));
  expect(rank("text-embedding-3-large")).toBeNull();
});
