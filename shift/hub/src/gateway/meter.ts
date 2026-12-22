import type { ModelPrice, ModelWire } from "@lictory/shift-contracts";
import { priceOf } from "@lictory/shift-contracts/prices";
import { isStandardTier } from "./request.ts";

/** What one model did in a call. Most calls have one; a compaction or an advisor adds another. */
type Part = {
  /** Null: the model that was asked for. */
  model: string | null;
  /** All input, with what was read from and written to a cache. */
  input: number;
  cached: number;
  written: number;
  /** Of `written`, what is kept for an hour. */
  writtenLong: number;
  output: number;
};
export type Metered = {
  parts: Part[];
  /** False: the provider never said what the call used, and `parts` holds an estimate. */
  complete: boolean;
  premium: boolean;
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value !== null && typeof value === "object" ? (value as Json) : {};
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
const length = (value: unknown) => (typeof value === "string" ? value.length : 0);

const readers: Record<ModelWire, (usage: Json) => Part[]> = {
  "anthropic-messages": (usage) => {
    // The outer numbers leave out what a compaction or an advisor used; the iterations hold all of it.
    const parts =
      Array.isArray(usage.iterations) && usage.iterations.length
        ? usage.iterations.map(object)
        : [usage];
    return parts.map((p) => {
      const cached = count(p.cache_read_input_tokens);
      const written = count(p.cache_creation_input_tokens);
      const own = p.type === undefined || p.type === "message" || p.type === "compaction";
      return {
        model: !own && typeof p.model === "string" ? p.model : null,
        input: count(p.input_tokens) + cached + written,
        cached,
        written,
        writtenLong: Math.min(written, count(object(p.cache_creation).ephemeral_1h_input_tokens)),
        output: count(p.output_tokens),
      };
    });
  },
  "openai-responses": (usage) => {
    const details = object(usage.input_tokens_details);
    return [part(count(usage.input_tokens), details, count(usage.output_tokens))];
  },
  "openai-chat": (usage) => {
    const input = count(usage.prompt_tokens);
    const details = object(usage.prompt_tokens_details);
    return [
      part(
        input,
        { ...details, cached_tokens: details.cached_tokens ?? usage.prompt_cache_hit_tokens },
        // Gemini leaves its thinking out of the completion and only counts it in the total.
        Math.max(count(usage.completion_tokens), count(usage.total_tokens) - input),
      ),
    ];
  },
};
function part(input: number, details: Json, output: number): Part {
  const cached = Math.min(input, count(details.cached_tokens));
  const written = Math.min(input - cached, count(details.cache_write_tokens));
  return { model: null, input, cached, written, writtenLong: 0, output };
}

const MAX_EVENT = 32 * 1024 * 1024;
const SMALL_EVENT = 8 * 1024;

/**
 * Reads a response as it passes, for what it says about its own usage. It never holds the stream up,
 * and what it does not understand it ignores.
 */
export class Meter {
  readonly #wire: ModelWire;
  readonly #requestBytes: number;
  readonly #stream: boolean;
  #usage: Json | null = null;
  #finished = false;
  #terminal = false;
  #broken = false;
  #premium: boolean | undefined;
  readonly #requestedPremium: boolean;
  /** Characters of the answer, for an estimate when the stream breaks off. */
  #answered = 0;
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #skipping = false;

  constructor(wire: ModelWire, stream: boolean, requestBytes: number, requestedPremium = false) {
    this.#requestedPremium = requestedPremium;
    this.#wire = wire;
    this.#stream = stream;
    this.#requestBytes = requestBytes;
  }

  /** The provider began to answer and then said that it cannot. */
  get broken(): boolean {
    return this.#broken;
  }
  /** A provider may keep the socket open after delivering the last usage event. */
  get terminal(): boolean {
    return this.#terminal;
  }
  push(chunk: Buffer): void {
    if (!this.#stream) return this.#keep(chunk);
    let from = 0;
    for (let to = chunk.indexOf(0x0a); to !== -1; to = chunk.indexOf(0x0a, from)) {
      this.#keep(chunk.subarray(from, to));
      this.#line();
      from = to + 1;
    }
    if (from < chunk.length) this.#keep(chunk.subarray(from));
  }
  #keep(part: Buffer): void {
    this.#pendingBytes += part.length;
    if (this.#pendingBytes > MAX_EVENT) {
      this.#skipping = true;
      this.#pending = [];
    } else if (!this.#skipping) this.#pending.push(part);
  }
  #take(): Buffer | null {
    const line = this.#skipping
      ? null
      : this.#pending.length === 1
        ? this.#pending[0]!
        : Buffer.concat(this.#pending);
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#skipping = false;
    return line;
  }
  #line(): void {
    const line = this.#take();
    if (!line || line.length < 6 || line.toString("latin1", 0, 5) !== "data:") return;
    if (line.length > SMALL_EVENT && !line.includes('"usage"')) return;
    const text = line.toString("utf8", 5).trim();
    if (text === "[DONE]") this.#terminal = this.#finished = true;
    else this.#event(parse(text));
  }
  #event(event: Json): void {
    if (event.type === "error" || event.type === "response.failed") this.#broken = true;
    switch (this.#wire) {
      case "anthropic-messages": {
        if (event.type === "message_start") this.#merge(object(event.message).usage);
        else if (event.type === "message_delta") {
          this.#merge(event.usage);
          if (object(event.delta).stop_reason) this.#terminal = true;
          this.#finished = true;
        } else if (event.type === "error") this.#finished = false;
        const delta = object(event.delta);
        this.#answered += length(delta.text) + length(delta.partial_json) + length(delta.thinking);
        return;
      }
      case "openai-responses": {
        const response = object(event.response);
        if (response.usage) {
          this.#merge(response.usage);
          this.#tier(response.service_tier);
          if (event.type === "response.completed" || event.type === "response.incomplete")
            this.#terminal = true;
          this.#finished = true;
        }
        this.#answered += length(event.delta);
        return;
      }
      case "openai-chat": {
        this.#merge(event.usage);
        this.#tier(event.service_tier);
        if (event.usage && Array.isArray(event.choices) && !event.choices.length)
          this.#terminal = this.#finished = true;
        for (const choice of Array.isArray(event.choices) ? event.choices.map(object) : []) {
          if (choice.finish_reason) this.#finished = true;
          const delta = object(choice.delta);
          this.#answered +=
            length(delta.content) + length(delta.reasoning_content) + length(delta.reasoning);
          for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : [])
            this.#answered += length(object(object(call).function).arguments);
        }
      }
    }
  }
  /** Later numbers replace earlier ones: every wire reports running totals. */
  #merge(usage: unknown): void {
    if (!usage || typeof usage !== "object") return;
    const known = Object.entries(usage).filter(([, v]) => v !== null && v !== undefined);
    this.#usage = { ...this.#usage, ...Object.fromEntries(known) };
    this.#tier(this.#usage.service_tier);
    this.#tier(this.#usage.speed);
  }
  #tier(tier: unknown): void {
    if (tier != null) this.#premium ||= !isStandardTier(tier);
  }

  /** What the call used. Asked once, when the response has ended one way or the other. */
  read(): Metered {
    if (!this.#stream) {
      const body = parse(this.#take()?.toString("utf8") ?? "");
      if (body.usage) {
        this.#merge(body.usage);
        this.#tier(body.service_tier);
        this.#finished = true;
      }
    } else this.#line();
    const parts = this.#usage ? readers[this.#wire](this.#usage) : [];
    const complete = this.#finished && parts.some((p) => p.input + p.output > 0);
    if (complete) return { parts, complete, premium: this.#premium ?? this.#requestedPremium };
    // About four characters make a token. Thinking the provider keeps to itself is not in it.
    if (!parts.length) parts.push(part(0, {}, 0));
    if (!parts.some((p) => p.input)) parts[0]!.input = Math.ceil(this.#requestBytes / 4);
    const known = parts.reduce((sum, p) => sum + p.output, 0);
    parts.at(-1)!.output += Math.max(0, Math.ceil(this.#answered / 4) - known);
    return { parts, complete, premium: this.#premium ?? this.#requestedPremium };
  }
}
function parse(text: string): Json {
  try {
    return object(JSON.parse(text));
  } catch {
    return {};
  }
}

type Priced = Parameters<typeof priceOf>[0];
/** Micro-dollars, rounded up, or null when a price is unknown. */
export function costOf(
  { parts, premium }: Pick<Metered, "parts" | "premium">,
  model: string,
  connection: Priced,
): number | null {
  if (premium) return null;
  let total = 0n;
  for (const p of parts) {
    const price = priceOf(connection, p.model ?? model);
    if (!price) return null;
    total += partCost(p, price);
  }
  return Number((total + 3_999_999n) / 4_000_000n);
}
function partCost(p: Part, { longContext, ...base }: ModelPrice): bigint {
  const price = longContext && p.input > longContext.above ? longContext : base;
  // Quarter units keep the 1.25x write rate exact until the one rounding for the whole call.
  const write =
    price === base && base.cacheWrite !== undefined ? base.cacheWrite * 4 : price.input * 5;
  return (
    BigInt(p.input - p.cached - p.written) * BigInt(price.input * 4) +
    BigInt(p.cached) * BigInt((price.cachedInput ?? price.input) * 4) +
    BigInt(p.written - p.writtenLong) * BigInt(write) +
    BigInt(p.writtenLong) * BigInt(price.input * 8) +
    BigInt(p.output) * BigInt(price.output * 4)
  );
}

/** Longer than any model answers at once today, for a request that sets no limit. */
const MAX_OUTPUT = 128_000;
/** More than a call is likely to use: three bytes a token, nothing cached, the longest answer. */
export function mostOf(
  request: { bytes: number; maxOutputTokens: number | null; model: string; answers?: number },
  connection: Priced,
): { tokens: number; microUsd: number | null } {
  const input = Math.ceil(request.bytes / 3);
  const output = Math.min(request.maxOutputTokens ?? MAX_OUTPUT * (request.answers ?? 1), 1e9);
  const parts = [part(input, {}, output)];
  return {
    tokens: input + output,
    microUsd: costOf({ parts, premium: false }, request.model, connection),
  };
}
