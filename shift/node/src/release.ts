import { existsSync, readFileSync } from "node:fs";
import { release as shape, type Release } from "@lictory/shift-contracts/releases";

const file = new URL("../../release.json", import.meta.url);
/** What this node is. `deploy/node/bundle.ts` writes the file; a checkout has none. */
export const release: Release = existsSync(file)
  ? shape.parse(JSON.parse(readFileSync(file, "utf8")))
  : { version: "0.0.0", image: "ghcr.io/chricarp/lictory-shift-engine:latest" };
