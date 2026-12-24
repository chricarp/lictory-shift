import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { ModelWire } from "@lictory/shift-contracts";

export type Seen = {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  text: string;
  body: Record<string, unknown>;
  /** Resolves when the connection of this request is gone. */
  closed: Promise<void>;
};
type Answer = (seen: Seen, response: ServerResponse) => unknown;

/** A model provider that answers as it is told and remembers what it was asked. */
export async function openProvider(answer: Answer) {
  const seen: Seen[] = [];
  const provider = { answer, seen, url: "", close: async () => {} };
  const server = http.createServer(async (request: IncomingMessage, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const text = Buffer.concat(parts).toString("utf8");
    const one: Seen = {
      method: request.method!,
      path: request.url!,
      headers: request.headers,
      text,
      body: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {},
      closed: new Promise((resolve) => response.on("close", resolve)),
    };
    seen.push(one);
    await provider.answer(one, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  provider.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  provider.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return provider;
}

export const json =
  (status: number, body: unknown, headers: Record<string, string> = {}): Answer =>
  (_, response) =>
    response
      .writeHead(status, { "content-type": "application/json", ...headers })
      .end(typeof body === "string" ? body : JSON.stringify(body));

const sse = (data: unknown) => {
  const type = (data as { type?: string }).type;
  const text = typeof data === "string" ? data : JSON.stringify(data);
  return `${type ? `event: ${type}\n` : ""}data: ${text}\n\n`;
};
/** Sends each event after a pause. `hang`: never ends. `cut`: breaks the connection instead of ending. */
export const stream =
  (events: unknown[], { everyMs = 0, end = "finish" as "finish" | "hang" | "cut" } = {}): Answer =>
  async (_, response) => {
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    response.flushHeaders();
    for (const event of events) {
      if (everyMs) await sleep(everyMs);
      if (response.destroyed) return;
      response.write(sse(event));
    }
    if (end === "finish") response.end();
    // After what was written had time to leave.
    if (end === "cut") setTimeout(() => response.destroy(), 50);
  };

/** 1200 tokens in, of which 1000 from the cache, and 40 out, as each protocol says it. */
export const events: Record<ModelWire, (text?: string) => unknown[]> = {
  "anthropic-messages": (text = "Hello") => [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        role: "assistant",
        usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } },
    { type: "message_stop" },
  ],
  "openai-responses": (text = "Hello") => [
    { type: "response.created", response: { id: "resp_1", usage: null } },
    { type: "response.output_text.delta", delta: text },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        service_tier: "default",
        usage: {
          input_tokens: 1200,
          input_tokens_details: { cached_tokens: 1000 },
          output_tokens: 40,
          total_tokens: 1240,
        },
      },
    },
  ],
  "openai-chat": (text = "Hello") => [
    { id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
    { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    {
      id: "c1",
      choices: [],
      usage: {
        prompt_tokens: 1200,
        prompt_tokens_details: { cached_tokens: 1000 },
        completion_tokens: 40,
        total_tokens: 1240,
      },
    },
    "[DONE]",
  ],
};
/** The same use in an answer that is not streamed. */
export const bodies: Record<ModelWire, unknown> = {
  "anthropic-messages": {
    type: "message",
    content: [{ type: "text", text: "Hello" }],
    usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 40 },
  },
  "openai-responses": (events["openai-responses"]()[2] as { response: unknown }).response,
  "openai-chat": {
    choices: [{ message: { content: "Hello" } }],
    usage: (events["openai-chat"]()[2] as { usage: unknown }).usage,
  },
};
