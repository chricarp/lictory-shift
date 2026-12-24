import type { ModelWire } from "@lictory/shift-contracts";
import {
  folded,
  isSpace,
  malformed,
  QUOTE,
  read,
  RequestProblem,
  stringEnd,
  valueEnd,
  type Member,
} from "./scan.ts";
import { checkHosts } from "./hosts.ts";

// Members that decide which model answers or what it costs.
const watched = new Set([
  "model",
  "models",
  "fallback",
  "fallbacks",
  "fallback_models",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "n",
  "best_of",
  "service_tier",
  "speed",
  "background",
  "store",
  "tools",
]);
export function topLevel(body: Buffer): Map<string, Member> {
  const members = new Map<string, Member>();
  let i = 0;
  const skip = () => {
    while (isSpace(body[i])) i++;
  };
  skip();
  if (body[i++] !== 0x7b) throw malformed();
  skip();
  while (body[i] !== 0x7d) {
    if (body[i] !== QUOTE) throw malformed();
    const keyEnd = stringEnd(body, i);
    const key = read<string>(body, { start: i, end: keyEnd });
    i = keyEnd;
    skip();
    if (body[i++] !== 0x3a) throw malformed();
    skip();
    const end = valueEnd(body, i);
    if (end === i) throw malformed();
    // Parsers differ in which of two they take, so what was checked might not be what is used.
    if (watched.has(folded(key))) {
      if (key !== folded(key) || members.has(key))
        throw new RequestProblem(`The request has more than one spelling of "${folded(key)}".`);
      members.set(key, { start: i, end });
    }
    i = end;
    skip();
    if (body[i] === 0x2c) {
      i++;
      skip();
      if (body[i] === 0x7d) throw malformed();
    } else if (body[i] !== 0x7d) throw malformed();
  }
  i++;
  skip();
  // A second document would reach the provider unread.
  if (i < body.length) throw malformed();
  return members;
}
export type ModelRequest = {
  model: string;
  stream: boolean;
  /** The most it may answer with, or null when it does not say. */
  maxOutputTokens: number | null;
  answers: number;
  /** Asks for a tier that is priced differently. */
  premium: string | null;
  /** The body to send, which differs from what came only when `usageAsked`. */
  body: Buffer;
  /** Usage at the end of a chat stream was asked for on the coding tool's behalf. */
  usageAsked: boolean;
};

const standardTiers = new Set<unknown>([undefined, null, "auto", "default", "standard", "flex"]);
export const isStandardTier = (tier: unknown) => standardTiers.has(tier) || tier === "batch";

/** Reads what the gateway decides on, and refuses what would step around the agent's models or go unmetered. */
export function readRequest(
  body: Buffer,
  wire: ModelWire,
  allowed: readonly string[],
  askForUsage: boolean,
  hostsLimited = false,
): ModelRequest {
  const members = topLevel(body);
  checkHosts(body, wire, hostsLimited);
  const value = (key: string): unknown => {
    const member = members.get(key);
    return member && read(body, member);
  };
  const model = value("model");
  if (typeof model !== "string") throw new RequestProblem("Name a model.", "model");
  const others = ["models", "fallback", "fallbacks", "fallback_models"].flatMap((key) =>
    modelNames(value(key)),
  );
  const tools = members.get("tools");
  // Some tools ask another model by themselves.
  if (
    tools &&
    ["advisor", "\\u"].some((text) => body.subarray(tools.start, tools.end).includes(text))
  )
    for (const tool of [read<unknown>(body, tools)].flat())
      if (String((tool as { type?: unknown } | null)?.type).startsWith("advisor"))
        others.push(String((tool as { model?: unknown }).model));
  const refused = [model, ...others].find((id) => !allowed.includes(id));
  if (refused !== undefined)
    throw new RequestProblem(
      `The agent of this job does not allow the model ${refused.slice(0, 200)}. It allows ${allowed.join(", ")}.`,
      "model",
    );
  if (value("background") === true)
    throw new RequestProblem(
      "Background responses cannot be metered. Send it without `background`.",
    );

  const stream = value("stream") === true;
  const limits = ["max_output_tokens", "max_completion_tokens", "max_tokens"]
    .map(value)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const answers = Math.max(1, Number(value("n")) || 1, Number(value("best_of")) || 1);
  const [tier, speed] = [value("service_tier"), value("speed")];
  const options = value("stream_options") as { include_usage?: unknown } | null | undefined;
  if (options != null && (typeof options !== "object" || Array.isArray(options)))
    throw new RequestProblem("Send stream_options as an object.");
  const usageAsked =
    askForUsage && wire === "openai-chat" && stream && options?.include_usage !== true;
  return {
    model,
    stream,
    answers,
    maxOutputTokens: limits.length ? Math.ceil(Math.max(...limits) * answers) : null,
    premium: [tier, speed].find((t) => !isStandardTier(t))?.toString() ?? null,
    body: withMembers(body, members, {
      ...(usageAsked && { stream_options: { ...options, include_usage: true } }),
      // OpenAI keeps answers for 30 days unless told not to.
      ...((wire === "openai-responses" ? value("store") !== false : value("store") === true) && {
        store: false,
      }),
    }),
    usageAsked,
  };
}
const modelNames = (value: unknown): string[] =>
  value === undefined || value === null
    ? []
    : [value]
        .flat()
        .map((v) => String(typeof v === "object" ? (v as { model?: unknown } | null)?.model : v));

/** The same document with these members of its outermost object set. */
function withMembers(
  body: Buffer,
  members: Map<string, Member>,
  set: Record<string, unknown>,
): Buffer {
  const open = body.indexOf(0x7b) + 1;
  for (const { key, at } of Object.keys(set)
    .map((key) => ({ key, at: members.get(key) }))
    // From the end, so the places of the others stay true.
    .toSorted((a, b) => (b.at?.start ?? 0) - (a.at?.start ?? 0))) {
    const text = JSON.stringify(set[key]);
    body = Buffer.concat(
      at
        ? [body.subarray(0, at.start), Buffer.from(text), body.subarray(at.end)]
        : [body.subarray(0, open), Buffer.from(`"${key}":${text},`), body.subarray(open)],
    );
  }
  return body;
}
