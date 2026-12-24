import { expect, test } from "vitest";
import { redactor } from "./redact.ts";

const secret = 'sk-live/"0123456789"+abc';

test("a secret is hidden in every form it is likely to appear in", () => {
  const { text, deep } = redactor(
    secret,
    "-----BEGIN KEY-----\nMIIabcdefghijklmnop\nqrstuvwxyz0123456789\n-----END KEY-----",
  );
  const base64 = Buffer.from(secret).toString("base64");
  for (const form of [
    secret,
    base64,
    encodeURIComponent(secret),
    JSON.stringify({ a: secret }),
    "MIIabcdefghijklmnop",
  ]) {
    const clean = text(`before ${form} after`);
    expect(clean).toMatch(/^before .*after$/);
    for (const part of ["0123456789", base64, "MIIabc"]) expect(clean).not.toContain(part);
  }
  expect(JSON.stringify(deep({ [secret]: [{ output: `x${secret}` }] }))).not.toContain(
    "0123456789",
  );
});

test("text that grows never shows the start of a secret", () => {
  const { partial, text } = redactor("super-secret-token");
  const whole = "The token is super-secret-token, keep it.";
  for (let n = 1; n <= whole.length; n++) expect(partial(whole.slice(0, n))).not.toMatch(/sup/);
  expect(text(whole)).toMatch(/^The token is .+, keep it\.$/);
});

test("short values blank nothing", () => {
  expect(redactor("true", "", null).text("true or false")).toBe("true or false");
});

test("a secret is forgotten once nobody has it any more", () => {
  const { add, text } = redactor("stays-for-good");
  const [one, two] = [add("shared-secret"), add("shared-secret", "of-the-second")];
  one();
  expect(text("shared-secret of-the-second")).toBe("[redacted] [redacted]");
  two();
  expect(text("shared-secret stays-for-good")).toBe("shared-secret [redacted]");
});
