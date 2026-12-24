import { expect, test } from "vitest";
import { Terminal } from "@xterm/headless/lib-headless/xterm-headless.mjs";
import { deviceCode, linesOf, vendorLink } from "./screen.ts";

async function printed(text: string) {
  const term = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  await new Promise<void>((done) => term.write(text, done));
  return linesOf(term);
}
const texts = (lines: Awaited<ReturnType<typeof printed>>) =>
  lines.map((line) => line.map((run) => run.text).join(""));

test("a link that is longer than the terminal is wide is whole, and the cursor is where one types", async () => {
  const link = `https://claude.ai/oauth/authorize?state=${"x".repeat(300)}`;
  const lines = await printed(`\u001b[31mVisit\u001b[0m\r\n${link}\r\nPaste code > `);
  expect(vendorLink(texts(lines), ["claude.ai"])).toBe(link);
  expect(lines[0]).toEqual([{ text: "Visit", look: "text-destructive" }]);
  expect(lines[2]!.map((run) => run.text)).toEqual(["Paste code > ", " "]);
});

test.each([
  "https://claude.ai.evil.test/x",
  "https://claude.ai@evil.test/",
  "http://claude.ai/",
  "https://claude.ai:8443/",
  "javascript:alert(1)//https://evil.test",
])("no button leads to %s", (text) => {
  expect(vendorLink([text], ["claude.ai"])).toBeNull();
});

test("the code for a device is found", () => {
  expect(deviceCode(["Enter LAB1-CODE2 there"])).toBe("LAB1-CODE2");
  expect(deviceCode(["Nothing here"])).toBeNull();
});
