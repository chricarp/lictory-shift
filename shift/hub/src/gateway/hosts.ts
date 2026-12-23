import type { ModelWire } from "@lictory/shift-contracts";
import {
  folded,
  isSpace,
  QUOTE,
  read,
  RequestProblem,
  stringEnd,
  valueEnd,
  type HostRule,
} from "./scan.ts";

// The job's own proxy decides which hosts a job reaches. A request to a model must not carry it
// further: a provider fetches from its network, and a model server of the company's from inside that.
// So a job gets images and documents itself and sends their bytes. Where hosts are limited, only the
// shapes below pass: what a provider runs by itself, and what we do not know, does not.

const words = (text: string) => new Set(text.trim().split(/\s+/));
const sampling = "temperature top_p top_k stream metadata service_tier";
const shapes: Record<ModelWire, { fields: Set<string>; tool: RegExp; untyped: boolean }> = {
  "anthropic-messages": {
    fields: words(`model messages system tools tool_choice max_tokens stop_sequences thinking
      output_config output_format context_management cache_control speed fallbacks inference_geo
      ${sampling}`),
    tool: /^(?:custom|(?:bash|text_editor|computer|memory|advisor|tool_search_tool)(?:_\w+)?)$/,
    untyped: true,
  },
  "openai-responses": {
    fields: words(`model input instructions tools tool_choice parallel_tool_calls max_tool_calls
      max_output_tokens text reasoning include store background truncation previous_response_id
      context_management stream_options top_logprobs client_metadata prompt_cache_key
      prompt_cache_retention safety_identifier user ${sampling}`),
    tool: /^(?:function|custom|namespace|tool_search|local_shell|apply_patch|computer|computer_use_preview|image_generation)$/,
    untyped: false,
  },
  "openai-chat": {
    fields: words(`model messages tools tool_choice parallel_tool_calls functions function_call
      max_tokens max_completion_tokens n best_of stop seed response_format stream_options store
      frequency_penalty presence_penalty repetition_penalty min_p logit_bias logprobs top_logprobs
      reasoning reasoning_effort include_reasoning thinking enable_thinking verbosity usage
      chat_template_kwargs modalities audio prediction prompt_cache_key prompt_cache_retention
      safety_identifier user cache_control tool_stream ${sampling}`),
    tool: /^(?:function|custom)$/,
    untyped: false,
  },
};
/** What tools take and gave, and descriptions of that. No provider reads media there. */
const opaque: Record<ModelWire, Set<string>> = {
  "anthropic-messages": words("input input_schema schema"),
  "openai-responses": words("arguments parameters schema output_schema"),
  "openai-chat": words("arguments parameters schema"),
};

const refuse = (rule: HostRule, message: string): never => {
  throw new RequestProblem(message, rule);
};
const media = /^(?:input_|output_)?(?:image|video|audio|file|document|media)s?(?:_ur[il]|_data)?$/;
/** Where a string is something to load, or null. `link`: it is an address, and nothing else. */
function loads(wire: ModelWire, container: string, key: string): "link" | "data" | null {
  if (/^ur[il]$/.test(key))
    return container === "source" ||
      media.test(container) ||
      // As some model servers take it: {"type":"image","url":…}.
      (wire === "openai-chat" && container === "content")
      ? "link"
      : null;
  return media.test(key) ? (/_ur[il]$/.test(key) ? "link" : "data") : null;
}
/** How a string begins, with its escapes read. */
const beginning = (body: Buffer, start: number, end: number) =>
  body
    .toString("utf8", start + 1, Math.min(end - 1, start + 1200))
    .replace(/\\(?:u([0-9a-f]{4})|(.))/gi, (_, code: string | undefined, other: string) =>
      code ? String.fromCharCode(Number.parseInt(code, 16)) : /[bfnrt]/.test(other) ? " " : other,
    );

type Frame = {
  list: boolean;
  /** The member this stands in, through any lists between. */
  name: string;
  /** The member being read. Null: its name comes next. */
  key: string | null;
  tool: boolean;
  typed: boolean;
};

/** Refuses what would make somebody else's machine fetch for the job. Reads every member, also one given twice. */
export function checkHosts(body: Buffer, wire: ModelWire, limited: boolean): void {
  const shape = shapes[wire];
  const stack: Frame[] = [];
  for (let i = 0; i < body.length;) {
    const c = body[i]!;
    const top = stack.at(-1);
    if (c === QUOTE) {
      const end = stringEnd(body, i);
      if (top && !top.list && top.key === null) {
        const raw = end - i > 400 ? "" : read<string>(body, { start: i, end });
        if (limited && stack.length === 1 && !shape.fields.has(raw))
          refuse(
            "field",
            `Hosts are limited for this job, and "${raw.slice(0, 80)}" in a model request is not known to stay within that. Send it without.`,
          );
        top.key = folded(raw);
        i = end;
        if (opaque[wire].has(raw)) {
          while (isSpace(body[i]) || body[i] === 0x3a) i++;
          i = valueEnd(body, i);
        }
        continue;
      }
      if (top) {
        const kind = loads(wire, top.name, top.list ? top.name : top.key!);
        const text = kind && beginning(body, i, end);
        if (text && !/^data:/i.test(text) && (kind === "link" || /:\/\/|^\s|^\/\//.test(text)))
          refuse(
            "address",
            `Send images and documents as data, not as an address (${top.key ?? top.name}): what a job fetches goes through its own proxy.`,
          );
        if (limited && top.tool && top.key === "type") {
          const type = end - i > 400 ? "" : read<string>(body, { start: i, end });
          if (!shape.tool.test(type))
            refuse(
              "tool",
              `Hosts are limited for this job, so the model provider may not run ${type.slice(0, 80) || "a tool"} for it.`,
            );
          top.typed = true;
        }
      }
      i = end;
      continue;
    }
    if (c === 0x7b || c === 0x5b) {
      const name = top ? (top.list ? top.name : top.key!) : "";
      const list = c === 0x5b;
      stack.push({ list, name, key: null, tool: !list && name === "tools", typed: false });
    } else if (c === 0x7d || c === 0x5d) {
      if (limited && top?.tool && !top.typed && !shape.untyped)
        refuse("tool", "Hosts are limited for this job. Say of which type each tool is.");
      stack.pop();
    } else if (c === 0x2c && top) top.key = null;
    i++;
  }
}
