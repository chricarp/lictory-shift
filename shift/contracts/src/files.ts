import { API } from "./api.ts";

// Files of a job: what people send along, and what its agent hands over.
//
// A message links to what was sent along with it, so it reads the same everywhere;
// the machine puts them beside the agent's workspace and names that place instead of the link.

export const MAX_FILE = 10 * 2 ** 20;
export const MAX_JOB_FILES = 50 * 2 ** 20;
/** With a new job they come in one request, so that the job never starts without them. */
export const MAX_START_FILES = 20 * 2 ** 20;

/** What agents hand to one job, of that. */
export const MAX_AGENT_FILES = 25 * 2 ** 20;
export const MOST_AGENT_FILES = 50;

/** What a browser may show. Anything else is only downloaded: it could be a page. */
const images: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
export const imageType = (name: string): string | undefined =>
  images[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];

/** A name that is safe as link text and as a file name. */
export const fileName = (name: string) =>
  name
    .replaceAll(/[^\p{L}\p{N}._-]+/gu, "-")
    .slice(-100)
    .replace(/^[.-]+/, "") || "file";
export const filePath = (jobId: string, id: string) => `${API}/jobs/${jobId}/files/${id}`;
export const fileLink = (jobId: string, file: { id: string; name: string }) =>
  `[${file.name}](${filePath(jobId, file.id)})`;
/** The links to files in a text, as `fileLink` writes them. */
export const fileLinks = () =>
  new RegExp(
    `\\[([\\p{L}\\p{N}_][\\p{L}\\p{N}._-]{0,99})\\]\\(${API}/jobs/(\\w+)/files/(\\w+)\\)`,
    "gu",
  );
export type JobFile = { id: string; name: string };
