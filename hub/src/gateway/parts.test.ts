import type { ModelPrice, ModelWire } from "@lictory/shift-contracts";
import { describe, expect, test } from "vitest";
import { costOf, Meter, mostOf } from "./meter.ts";
import { readRequest } from "./request.ts";
import { RequestProblem } from "./scan.ts";
import { price } from "./test/attempt.ts";
import { events } from "./test/provider.ts";
import { addressProblem, urlProblem } from "./upstream.ts";

const connection = (own: ModelPrice) => ({
  provider: "self-hosted" as const,
  models: [{ id: "big", price: own }],
});

const read = (
  body: object | string,
  wire: ModelWire = "openai-chat",
  ask = true,
  hostsLimited = false,
) =>
  readRequest(
    Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
    wire,
    ["big", "é"],
    ask,
    hostsLimited,
  );
const metered = (wire: ModelWire, all: unknown[], size = Infinity, requestBytes = 400) => {
  const meter = new Meter(wire, true, requestBytes);
  const text = Buffer.from(
    all
      .map((e) => `event: x\r\ndata: ${typeof e === "string" ? e : JSON.stringify(e)}\r\n\r\n`)
      .join(""),
  );
  for (let i = 0; i < text.length; i += size)
    meter.push(text.subarray(i, i + Math.min(size, text.length)));
  return meter.read();
};

describe("a request", () => {
  test("goes on byte for byte, apart from the question for usage", () => {
    const odd =
      ' {"messages":[{"content":"a \\"model\\": \\\\"}], "model" : "big" , "x":[{"y":"}"}],"stream":true } ';
    expect(read(odd, "anthropic-messages").body.toString()).toBe(odd);
    const asked = read(odd);
    expect(asked.usageAsked).toBe(true);
    expect(JSON.parse(asked.body.toString())).toEqual({
      ...JSON.parse(odd),
      stream_options: { include_usage: true },
    });
    const kept = read({
      model: "big",
      stream: true,
      stream_options: { include_obfuscation: false },
    });
    expect(JSON.parse(kept.body.toString()).stream_options).toEqual({
      include_obfuscation: false,
      include_usage: true,
    });
    expect(read({ model: "é" }).model).toBe("é");
  });
  test("says what it may use at most", () => {
    expect(read({ model: "big", max_tokens: 100, n: 3 }).maxOutputTokens).toBe(300);
    expect(read({ model: "big" }).maxOutputTokens).toBeNull();
    expect(read({ model: "big", service_tier: "priority" }).premium).toBe("priority");
    const models = connection(price);
    expect(mostOf({ bytes: 3000, maxOutputTokens: 1000, model: "big" }, models)).toEqual({
      tokens: 2000,
      microUsd: 18_000,
    });
    expect(mostOf({ bytes: 3, maxOutputTokens: 1, model: "x" }, models).microUsd).toBeNull();
  });
  test.each([
    '{"model":"big"}{"model":"other"}',
    '{"model":"big"},',
    '{"model":"big",}',
    '{"model":"big" "a":1}',
    '{"model":"big","a":"',
    '{"model":"big","a":[}',
    '"big"',
    "null",
  ])("refuses %s", (body) => expect(() => read(body)).toThrow(RequestProblem));
  test("cannot leave the meter behind in the background", () =>
    expect(() => read({ model: "big", background: true }, "openai-responses")).toThrow(
      RequestProblem,
    ));
});

describe("the hosts of a job", () => {
  const image = "data:image/png;base64,iVBORw0KGgo=";
  const inside = "http://10.0.0.5:8080/admin";
  /** What agents send, with things in it that only look like something to fetch. */
  const usual: Record<ModelWire, object> = {
    "anthropic-messages": {
      model: "big",
      max_tokens: 10,
      system: [{ type: "text", text: `See ${inside}`, cache_control: { type: "ephemeral" } }],
      tools: [
        { name: "Open", input_schema: { properties: { url: { type: "string" }, tools: {} } } },
        { type: "bash_20250124", name: "bash" },
      ],
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool_use", name: "Open", input: { source: { url: inside }, image: inside } },
            { type: "web_search_tool_result", content: [{ url: "https://example.com/" }] },
          ],
        },
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } },
            { type: "search_result", source: "https://example.com/", content: [] },
          ],
        },
      ],
    },
    "openai-responses": {
      model: "big",
      instructions: inside,
      store: false,
      tools: [
        { type: "function", name: "open", parameters: { image_url: { default: inside } } },
        { type: "namespace", name: "docs", tools: [{ type: "function", name: "read" }] },
      ],
      input: [
        { role: "user", content: [{ type: "input_image", image_url: image, file_url: null }] },
        { type: "function_call", name: "open", arguments: JSON.stringify({ image_url: inside }) },
      ],
    },
    "openai-chat": {
      model: "big",
      tools: [{ type: "function", function: { name: "open", parameters: { url: {} } } }],
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: image } }] },
        { role: "user", content: [{ type: "file", file: { file_data: "JVBERi0=" } }] },
        { role: "assistant", content: inside },
      ],
    },
  };
  test.each(["anthropic-messages", "openai-responses", "openai-chat"] as const)(
    "let what agents send over %s pass",
    (wire) => {
      for (const limited of [false, true])
        expect(read(usual[wire], wire, false, limited).body.toString()).toBe(
          JSON.stringify(usual[wire]),
        );
    },
  );

  const user = (part: unknown) => [{ role: "user", content: [part] }];
  const source = (url: string) => ({ type: "image", source: { type: "url", url } });
  test.each<[ModelWire, object | string]>([
    ["anthropic-messages", { messages: user(source(inside)) }],
    ["anthropic-messages", { messages: user(source("https://example.com/a.png")) }],
    [
      "anthropic-messages",
      {
        messages: user({ type: "tool_result", content: [{ ...source(inside), type: "document" }] }),
      },
    ],
    // The second of two is what our own parser would see.
    [
      "anthropic-messages",
      `{"model":"big","messages":[{"content":[{"source":{"url":"${inside}","url":"${image}"}}]}]}`,
    ],
    ["openai-responses", { input: user({ type: "input_image", image_url: inside }) }],
    ["openai-responses", { input: user({ type: "input_file", file_url: inside }) }],
    [
      "openai-responses",
      { input: [{ output: { type: "computer_screenshot", image_url: inside } }] },
    ],
    ["openai-chat", { messages: user({ type: "image_url", image_url: { url: inside } }) }],
    ["openai-chat", { messages: user({ type: "image_url", image_url: inside }) }],
    ["openai-chat", { messages: user({ type: "image_url", image_url: "file:///etc/passwd" }) }],
    ["openai-chat", { messages: user({ type: "video_url", video_url: { url: inside } }) }],
    ["openai-chat", { messages: user({ type: "audio_url", audio_url: { url: inside } }) }],
    ["openai-chat", { messages: user({ type: "file", file: { file_data: inside } }) }],
    ["openai-chat", { messages: user({ type: "image", image: inside }) }],
    ["openai-chat", { messages: user({ type: "video", video: [inside] }) }],
    ["openai-chat", { messages: user({ type: "image", url: inside }) }],
    ["openai-chat", { messages: user({ type: "image_url", IMAGE_URL: { Url: inside } }) }],
    [
      "openai-chat",
      `{"model":"big","messages":[{"content":[{"im\\u0061ge_url":{"url":"\\u0068ttp:\\/\\/10.0.0.5"}}]}]}`,
    ],
  ])("hold over %s for an address in %j", (wire, body) => {
    const whole = typeof body === "string" ? body : { model: "big", ...body };
    for (const limited of [false, true])
      expect(() => read(whole, wire, false, limited)).toThrow(
        expect.objectContaining({ kind: "address" }),
      );
  });

  test.each<[ModelWire, object, "tool" | "field"]>([
    ["anthropic-messages", { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }, "tool"],
    ["anthropic-messages", { tools: [{ type: "web_search_20250305" }] }, "tool"],
    ["anthropic-messages", { tools: [{ type: "code_execution_20250825" }] }, "tool"],
    ["anthropic-messages", { tools: [{ type: "mcp_toolset", mcp_server_name: "x" }] }, "tool"],
    ["anthropic-messages", { mcp_servers: [{ type: "url", url: "https://example.com" }] }, "field"],
    ["anthropic-messages", { container: { skills: [] } }, "field"],
    ["openai-responses", { tools: [{ type: "mcp", server_url: "https://example.com" }] }, "tool"],
    ["openai-responses", { tools: [{ type: "web_search" }] }, "tool"],
    ["openai-responses", { tools: [{ type: "code_interpreter" }] }, "tool"],
    ["openai-responses", { tools: [{ type: "namespace", tools: [{ type: "mcp" }] }] }, "tool"],
    ["openai-responses", { input: [{ tools: [{ type: "web_search" }] }] }, "tool"],
    ["openai-responses", { tools: [{ server_url: "https://example.com" }] }, "tool"],
    ["openai-responses", { prompt: { id: "pmpt_1" } }, "field"],
    ["openai-chat", { web_search_options: {} }, "field"],
    ["openai-chat", { plugins: [{ id: "web" }] }, "field"],
    ["openai-chat", { tools: [{ type: "openrouter:web_search" }] }, "tool"],
  ])("keep a provider over %s from running %j", (wire, body, kind) => {
    const whole = { model: "big", ...body };
    expect(() => read(whole, wire, false, true)).toThrow(expect.objectContaining({ kind }));
    // Where the job may reach the internet itself, this gives it nothing.
    expect(read(whole, wire, false).model).toBe("big");
  });
  test("reads a request nested without end in one pass", () => {
    const deep = `{"model":"big","messages":${"[".repeat(2_000_000)}${"]".repeat(2_000_000)}}`;
    const began = performance.now();
    read(deep, "anthropic-messages", false, true);
    expect(performance.now() - began).toBeLessThan(5_000);
  });
  test("go with a request nobody keeps", () => {
    const sent = (body: object, wire: ModelWire) =>
      JSON.parse(read({ model: "big", ...body }, wire).body.toString());
    expect(sent({}, "openai-responses").store).toBe(false);
    expect(sent({ stream: true, store: true, n: 1 }, "openai-chat")).toEqual({
      model: "big",
      stream: true,
      store: false,
      n: 1,
      stream_options: { include_usage: true },
    });
    expect(sent({}, "openai-chat")).not.toHaveProperty("store");
  });
});

describe("the meter", () => {
  test.each(["anthropic-messages", "openai-responses", "openai-chat"] as const)(
    "reads %s however the bytes are cut",
    (wire) => {
      for (const size of [1, 7, 64, Infinity])
        expect(metered(wire, events[wire]("ü".repeat(20)), size)).toMatchObject({
          complete: true,
          parts: [{ input: 1200, cached: 1000, output: 40 }],
        });
    },
  );
  test("keeps what is known of a broken stream and estimates the rest", () => {
    const broken = metered(
      "anthropic-messages",
      events["anthropic-messages"]("a".repeat(800)).slice(0, 3),
    );
    expect(broken).toMatchObject({
      complete: false,
      parts: [{ input: 1200, cached: 1000, output: 200 }],
    });
    expect(metered("openai-chat", events["openai-chat"]("a".repeat(80)).slice(0, 1))).toMatchObject(
      {
        complete: false,
        parts: [{ input: 100, output: 20 }],
      },
    );
  });
  test("counts what a compaction and an advisor used beside the answer", () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      iterations: [
        { type: "compaction", input_tokens: 1000, output_tokens: 100 },
        { type: "message", input_tokens: 10, output_tokens: 5 },
        { type: "advisor_message", model: "unpriced", input_tokens: 7, output_tokens: 7 },
      ],
    };
    const all = metered("anthropic-messages", [{ type: "message_delta", usage }]);
    expect(all.parts.map((p) => p.input + p.output)).toEqual([1100, 15, 14]);
    expect(costOf(all, "big", connection(price))).toBeNull();
  });
  test("counts Gemini's hidden thinking as output", () => {
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 65 };
    expect(
      metered("openai-chat", [{ choices: [{ finish_reason: "stop" }], usage }]).parts[0]!.output,
    ).toBe(55);
  });
});

describe("a cost", () => {
  const cost = (part: object, own: object = {}, premium = false) =>
    costOf(
      {
        parts: [
          { model: null, input: 0, cached: 0, written: 0, writtenLong: 0, output: 0, ...part },
        ],
        premium,
      },
      "big",
      connection({ ...price, ...own }),
    );
  const million = 1_000_000;
  test("prices each kind of token by its own", () => {
    expect(cost({ input: million, cached: million })).toBe(300_000);
    expect(cost({ input: million, written: million })).toBe(3_750_000);
    expect(cost({ input: million, written: million, writtenLong: million })).toBe(6_000_000);
    expect(cost({ input: million, written: million }, { cacheWrite: 1 })).toBe(1);
    expect(cost({ input: million, cached: million }, { cachedInput: undefined })).toBe(3_000_000);
    expect(cost({ output: 1 })).toBe(15);
  });
  test("moves a long call to its long price", () => {
    const longContext = { above: 200_000, input: 6_000_000, output: 22_500_000 };
    expect(cost({ input: 200_000 }, { longContext })).toBe(600_000);
    expect(cost({ input: 200_001 }, { longContext })).toBe(1_200_006);
  });
  test("is unknown for another tier", () => expect(cost({ input: 1 }, {}, true)).toBeNull());
});

describe("addresses", () => {
  test.each([
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "2002:a9fe:a9fe::1",
    "fe80::1",
    "fd00:ec2::254",
    "0.0.0.0",
    "::",
    "100.100.100.200",
    "168.63.129.16",
    "224.0.0.1",
  ])("%s is never reached", (address) => expect(addressProblem(address, false)).not.toBeNull());
  test.each([
    "10.0.0.1",
    "127.0.0.1",
    "192.168.1.1",
    "::1",
    "fd12::1",
    "::ffff:10.0.0.1",
    "100.64.0.1",
  ])("%s only by an administrator", (address) => {
    expect(addressProblem(address, false)).toBeNull();
    expect(addressProblem(address, true)).not.toBeNull();
  });
  test("public ones by everyone", () => {
    expect(addressProblem("93.184.215.14", true)).toBeNull();
    expect(urlProblem("https://api.example.test/v1", true)).toBeNull();
    expect(urlProblem("file:///etc/passwd", false)).not.toBeNull();
    expect(urlProblem("http://0xa9.0xfe.0xa9.0xfe/", false)).not.toBeNull();
  });
});

test("rounds once across all iterations of one call", () => {
  const iterations = [33, 56, 11].map((input_tokens) => ({ type: "message", input_tokens }));
  const usage = metered("anthropic-messages", [{ type: "message_delta", usage: { iterations } }]);
  expect(costOf(usage, "big", connection({ input: 10_000, output: 1 }))).toBe(1);
});

test("an interrupted call retains usage from every reported iteration", () => {
  const iterations = [
    { type: "compaction", input_tokens: 1000, output_tokens: 100 },
    { type: "message", input_tokens: 10, output_tokens: 1 },
  ];
  const result = metered("anthropic-messages", [
    { type: "message_start", message: { usage: { iterations } } },
  ]);
  expect(result.parts.map((p) => p.input)).toEqual([1000, 10]);
});

test("chat options cannot expand a string into a field for every character", () => {
  expect(() => read({ model: "big", stream: true, stream_options: "x".repeat(4096) })).toThrow(
    RequestProblem,
  );
});

test("reserves every chat answer, including calls with no explicit output limit", () => {
  const models = connection(price);
  const estimate = (n: number) => mostOf({ ...read({ model: "big", n }), bytes: 300 }, models);
  expect.soft(estimate(3).tokens).toBeGreaterThan(estimate(1).tokens);
  expect(read({ model: "big", max_tokens: 1000, max_output_tokens: 1 }).maxOutputTokens).toBe(1000);
});
