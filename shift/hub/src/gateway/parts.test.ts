import type { ModelPrice, ModelWire } from "@lictory/shift-contracts";
import { describe, expect, test } from "vitest";
import { costOf, Meter, mostOf } from "./meter.ts";
import { readRequest, RequestProblem } from "./request.ts";
import { price } from "./test/attempt.ts";
import { events } from "./test/provider.ts";
import { addressProblem, urlProblem } from "./upstream.ts";

const connection = (own: ModelPrice) => ({
  provider: "self-hosted" as const,
  models: [{ id: "big", price: own }],
});

const read = (body: object | string, wire: ModelWire = "openai-chat", ask = true) =>
  readRequest(
    Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
    wire,
    ["big", "é"],
    ask,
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
    expect(read(odd, "openai-responses").body.toString()).toBe(odd);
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
