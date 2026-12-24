// A model provider that always says the same, in the three protocols the gateway speaks. Prints its
// port, and then what it was asked.
import { createServer } from "node:http";

const TEXT = "Hello from the gateway.";
const usage = { input_tokens: 11, output_tokens: 7 };
const anthropic = (model) => {
  const message = { id: "msg_1", type: "message", role: "assistant", model, stop_sequence: null };
  return {
    whole: { ...message, content: [{ type: "text", text: TEXT }], stop_reason: "end_turn", usage },
    parts: [
      { type: "message_start", message: { ...message, content: [], stop_reason: null, usage } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: TEXT } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
      { type: "message_stop" },
    ],
  };
};
const responses = (model) => {
  const part = { type: "output_text", text: TEXT, annotations: [] };
  const item = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [part],
  };
  const response = {
    id: "resp_1",
    object: "response",
    created_at: 1,
    model,
    status: "completed",
    output: [item],
  };
  const total = {
    ...usage,
    total_tokens: 18,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  const at = { item_id: "msg_1", output_index: 0, content_index: 0 };
  return {
    whole: { ...response, usage: total },
    parts: [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...item, status: "in_progress", content: [] },
      },
      { type: "response.content_part.added", ...at, part: { ...part, text: "" } },
      { type: "response.output_text.delta", ...at, delta: TEXT },
      { type: "response.output_text.done", ...at, text: TEXT },
      { type: "response.content_part.done", ...at, part },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { ...response, usage: total } },
    ].map((e, sequence_number) => ({ ...e, sequence_number })),
  };
};
const chat = (model) => {
  const base = { id: "chat_1", created: 1, model };
  const total = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
  const choice = (delta, finish_reason = null) => [{ index: 0, delta, finish_reason }];
  return {
    whole: {
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: TEXT }, finish_reason: "stop" }],
      usage: total,
    },
    parts: [
      { choices: choice({ role: "assistant", content: TEXT }) },
      { choices: choice({}, "stop") },
      { choices: [], usage: total },
    ].map((e) => ({ ...base, object: "chat.completion.chunk", ...e })),
  };
};
const routes = {
  "/gateway/v1/messages": anthropic,
  "/gateway/v1/responses": responses,
  "/gateway/v1/chat/completions": chat,
};

createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const path = req.url.split("?")[0];
  const body = text ? JSON.parse(text) : {};
  const key = req.headers.authorization?.replace("Bearer ", "") ?? req.headers["x-api-key"] ?? null;
  console.log(JSON.stringify({ path, model: body.model ?? null, key, body }));
  const route = routes[path];
  if (!route)
    return res
      .writeHead(404, { "content-type": "application/json" })
      .end('{"error":{"message":"No."}}');
  const { whole, parts } = route(body.model);
  if (!body.stream)
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(whole));
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const part of parts)
    res.write(`${part.type ? `event: ${part.type}\n` : ""}data: ${JSON.stringify(part)}\n\n`);
  res.end(route === chat ? "data: [DONE]\n\n" : undefined);
})
  .listen(0, "127.0.0.1")
  .once("listening", function () {
    console.log(this.address().port);
  });
