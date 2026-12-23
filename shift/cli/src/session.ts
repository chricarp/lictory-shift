import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ApiError } from "@lictory/shift-contracts/api";
import type { Api } from "@lictory/shift-hub/app";
import { hc } from "hono/client";

/** Something the person can fix. Printed without a stack. */
export class UserError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 6) {
    super(message);
    this.exitCode = exitCode;
  }
}

type Saved = { url: string; token: string };
const file = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  "lictory-shift",
  "session.json",
);

export function save(session: Saved): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(session), { mode: 0o600 });
  // The mode above applies only to a new file.
  chmodSync(file, 0o600);
  return file;
}
export const forget = () => rmSync(file, { force: true });

function load(): Saved {
  const { SHIFT_URL, SHIFT_TOKEN } = process.env;
  if (SHIFT_URL && SHIFT_TOKEN) return { url: SHIFT_URL, token: SHIFT_TOKEN };
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new UserError(
      "Sign in first: lictory-shift login <url>. In CI set SHIFT_URL and SHIFT_TOKEN.",
    );
  }
}

export function connect(session: Saved = load()) {
  const headers = { authorization: `Bearer ${session.token}` };
  return { url: session.url, headers, api: hc<Api>(session.url, { headers }).api.v1 };
}
export type Client = ReturnType<typeof connect>;

/** The body of a good answer. A refusal becomes the server's own words. */
export async function read<T>(
  request: Promise<{ ok: boolean; status: number; json(): Promise<T> }>,
): Promise<Exclude<T, ApiError>> {
  const response = await request.catch((error: Error) => {
    const cause = (error.cause as Error | undefined)?.message;
    throw new UserError(`Cannot reach the server${cause ? `: ${cause}` : "."}`, 5);
  });
  const body = (await response.json().catch(() => null)) as T | ApiError | null;
  if (!response.ok || body === null) {
    const { kind, message } = (body as ApiError | null)?.error ?? {};
    const away = body === null || response.status >= 500 || response.status === 429;
    throw new UserError(
      message ?? `The server answered ${response.status}.`,
      away ? 5 : kind === "nothing_to_do" ? 7 : 6,
    );
  }
  return body as Exclude<T, ApiError>;
}
