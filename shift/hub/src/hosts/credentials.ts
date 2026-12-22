import type { gitCredentialResponse } from "@lictory/shift-contracts/node-protocol";
import type { z } from "zod";
import type { ProjectRow } from "../domain/access.ts";
import type { Hub } from "../domain/core.ts";

/** A short-lived credential for one repository. Null: the repository needs none. */
export async function gitCredential(
  _hub: Hub,
  _project: ProjectRow,
  _purpose: "read" | "publish",
): Promise<z.output<typeof gitCredentialResponse>> {
  return null;
}
