import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compound } from "./copy.mjs";

const license = readFileSync(join(import.meta.dirname, "../../../../LICENSE"), "utf8").trim();

// Allow technical identifiers (t3.json, t3-code, @t3tools, local storage keys,
// RPC identifiers and minifier variables), the third-party license inventory
// and plain attribution in notices. A URL object's /favicon.ico is a web
// preview request for another site. Only the app's HTML can name its icon.
export function verify(client) {
  const read = (p) => readFileSync(join(client, p), "utf8");
  let scripts = "";
  for (const path of readdirSync(client, { recursive: true })) {
    if (!/\.(js|html|svg|css|webmanifest)$/.test(path)) continue;
    const contents = read(path);
    if (path.endsWith(".js")) scripts += contents;
    const bad =
      new RegExp(compound.source, "u").exec(contents) ??
      /(?:T3 (?:Code|Chat|Connect|Tools|threads?|server|environment|feedback)|t3\.codes\b|M33\.4509 93V47|apple-touch-icon\.png|t3-black-web)/.exec(
        contents,
      );
    if (bad)
      throw new Error(
        path + " still contains " + contents.slice(Math.max(0, bad.index - 50), bad.index + 70),
      );
  }
  if (
    !/Unofficial fork of T3(?:\u00a0|\\xa0|\\u00a0)Code/i.test(scripts) ||
    !read("notices.txt").includes(license)
  )
    throw new Error("The workspace must name its origin and serve the MIT notice.");
  const html = read("index.html");
  if (
    !html.includes("<title>Lictory Shift</title>") ||
    html.includes("favicon.ico") ||
    !html.includes("/shift.svg") ||
    JSON.parse(read("manifest.webmanifest")).name !== "Lictory Shift"
  )
    throw new Error("Check the workspace title and icons.");
}
if (import.meta.main) verify(join(import.meta.dirname, "dist/client"));
