import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { bundledPackages, writeContents } from "../deploy/engine/contents.ts";

test("the image names every package in a bundle, once in each version", () => {
  const root = mkdtempSync(join(tmpdir(), "shift-contents-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const put = (path: string, content: object) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(content));
  };
  const store = "node_modules/.pnpm";
  put(`${store}/a@1.0.0/node_modules/a/package.json`, { name: "a", version: "1.0.0", main: "x" });
  put(`${store}/a@2.0.0/node_modules/a/package.json`, { name: "a", version: "2.0.0" });
  put(`${store}/@b+c@3.0.0_a@1.0.0/node_modules/@b/c/package.json`, {
    name: "@b/c",
    version: "3.0.0",
    license: "MIT",
  });
  put("dist/bin.mjs.map", {
    sources: [
      "../src/bin.ts",
      null,
      `../${store}/a@1.0.0/node_modules/a/index.js`,
      `../${store}/a@1.0.0/node_modules/a/lib/other.js`,
    ],
  });
  put("dist/assets/app.js.map", {
    sources: [
      `../../${store}/a@2.0.0/node_modules/a/index.js`,
      `../../${store}/@b+c@3.0.0_a@1.0.0/node_modules/@b/c/dist/index.js`,
    ],
  });
  put("dist/client/assets/app.js.map", {
    sources: [`../../${store}/a@2.0.0/node_modules/a/index.js`],
  });
  const image = join(root, "image");
  writeContents(image, bundledPackages(join(root, "dist")));
  const said = globSync("**/package.json", { cwd: image }).map((file) =>
    JSON.parse(readFileSync(join(image, file), "utf8")),
  );
  expect(said).toHaveLength(3);
  expect(said).toEqual(
    expect.arrayContaining([
      { name: "a", version: "1.0.0" },
      { name: "a", version: "2.0.0" },
      { name: "@b/c", version: "3.0.0", license: "MIT" },
    ]),
  );
  put("silent/bin.mjs.map", { sources: ["../src/bin.ts"] });
  expect(() => bundledPackages(join(root, "silent"))).toThrow();
});
