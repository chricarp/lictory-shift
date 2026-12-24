import { expect, it } from "vitest";
import { createSteady } from "./steady.ts";

it("is not steady when it just appeared", () => {
  const steady = createSteady(1000);
  steady.see([0, 100], 1000);
  expect(steady.settled(1500)).toBe(false);
  expect(steady.settled(1700)).toBe(true);
});
it("starts again when something pushed it", () => {
  const steady = createSteady(0);
  steady.see([0, 100], 0);
  steady.see([0, 160], 5000);
  expect(steady.settled(5300)).toBe(false);
  steady.see([0, 160], 5600);
  expect(steady.settled(5700)).toBe(true);
});
it("allows what the person scrolled there", () => {
  const steady = createSteady(0);
  steady.see([0, 100], 0);
  steady.scrolled(4990);
  steady.see([0, 160], 5000);
  expect(steady.settled(5010)).toBe(true);
});
