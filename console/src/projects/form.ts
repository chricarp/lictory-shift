import type { ProjectInput } from "@lictory/shift-contracts";
import type { Project } from "../lib/queries.ts";
import { storage } from "../lib/store.ts";

/** A project as the API takes it back: every save sends the whole of it. */
export const inputOf = ({
  name,
  key,
  visibility,
  repository,
  defaultAgentId,
  instructions,
  setupCommand,
  policy,
}: Pick<Project, keyof ProjectInput>): ProjectInput => ({
  name,
  key,
  visibility,
  repository,
  defaultAgentId,
  instructions,
  setupCommand,
  policy,
});

export const fixReady = (branch = "main") => `When ${branch} breaks, have a fix ready`;
export const repairCost =
  "An agent prepares a change for review, up to 5 times a day. Each uses your model budget.";
export const rerunFirst = `Shift first runs what failed once more, unless that may deploy. ${repairCost}`;

/** PAY from “Payments”, WEBA from “Web app”: something short a person would have typed. */
export function keyFrom(name: string): string {
  const words = name
    .normalize("NFKD")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const initials =
    words.length > 2
      ? words.map((w) => w[0]).join("")
      : words.join("").slice(0, words.length > 1 ? 4 : 3);
  const key = initials.replace(/^[0-9]+/, "").slice(0, 10);
  return key.length > 1 ? key : "";
}

/** git@host:owner/name is what code hosts offer to copy. Shift asks for the same one over HTTPS. */
export const webAddress = (address: string) =>
  address
    .trim()
    .replace(/^(?:ssh:\/\/)?git@([^:/\s]+)(?::\d+(?=\/))?[:/]\/*(?=[^/\s])/, "https://$1/");
/** owner/name from the address of a repository, whatever host it is on. */
export function fullNameFrom(address: string): string {
  try {
    return new URL(address).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  } catch {
    return "";
  }
}
/** “Web app” from acme/web-app. */
export function nameFrom(fullName: string): string {
  const words = fullName
    .split("/")
    .at(-1)!
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .join(" ");
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 80);
}

// Making a GitHub app leaves the console. What a new project was for waits in the tab until then.
const LEFT = "new-project";
export const leave = (address: string | null) => storage.write(LEFT, address, "session");
/** The address somebody typed before they went to connect its host. Null: nobody did. */
export const leftAt = () => storage.read<string | null>(LEFT, null, "session");
