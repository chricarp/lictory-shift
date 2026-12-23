import { API } from "./api.ts";

// Files people send along with a message. The message links to them, so it reads the same everywhere;
// the machine puts them beside the agent's workspace and names that place instead of the link.

export const MAX_FILE = 10 * 2 ** 20;
export const MAX_JOB_FILES = 50 * 2 ** 20;
/** With a new job they come in one request, so that the job never starts without them. */
export const MAX_START_FILES = 20 * 2 ** 20;

/** A name that is safe as link text and as a file name. */
export const fileName = (name: string) =>
  name
    .replaceAll(/[^\p{L}\p{N}._-]+/gu, "-")
    .slice(-100)
    .replace(/^[.-]+/, "") || "file";
export const fileLink = (jobId: string, file: { id: string; name: string }) =>
  `[${file.name}](${API}/jobs/${jobId}/files/${file.id})`;
/** The links to files in a text, as `fileLink` writes them. */
export const fileLinks = () =>
  new RegExp(
    `\\[([\\p{L}\\p{N}_][\\p{L}\\p{N}._-]{0,99})\\]\\(${API}/jobs/(\\w+)/files/(\\w+)\\)`,
    "gu",
  );
export type JobFile = { id: string; name: string };
