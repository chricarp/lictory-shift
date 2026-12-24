import { ORCHESTRATION_PROTOCOL } from "./protocol.ts";

type Waiting = {
  chunk: (value: unknown) => void;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
type Frame =
  | { _tag: "Chunk"; requestId: string; values: unknown[] }
  | {
      _tag: "Exit";
      requestId: string;
      exit: { _tag: "Success"; value: unknown } | { _tag: "Failure" };
    }
  | { _tag: "Pong" | "Defect" };

/** The engine shares its user with the agent, so what answers may be the agent, without end. */
const MAX_BYTES = 64 * 2 ** 20;

/** The engine answered with a failure, so asking the same again gives the same. */
export class EngineRefused extends Error {}

const says = (value: unknown): string | null => {
  // Failures nest their cause; the deepest message is the useful one.
  let found: string | null = null;
  const walk = (v: unknown, depth: number) => {
    if (depth > 8 || !v || typeof v !== "object") return;
    for (const [key, inner] of Object.entries(v)) {
      if ((key === "message" || key === "detail") && typeof inner === "string" && inner)
        found = inner;
      else walk(inner, depth + 1);
    }
  };
  walk(value, 0);
  return found;
};

/** One connection to an engine: HTTP for commands with a plain answer, a WebSocket for the rest. */
export class EngineClient {
  readonly #url: string;
  readonly #headers: Record<string, string>;
  #socket: WebSocket | null = null;
  #waiting = new Map<string, Waiting>();
  #next = 0;
  /** What the engine sent made no sense, so connecting again would not help. */
  #broken: Error | null = null;
  /** Called when the connection ends. Everything still waiting has been rejected by then. */
  onClose: (broken: Error | null) => void = () => {};

  constructor(url: string, token: string) {
    this.#url = url;
    this.#headers = {
      authorization: `Bearer ${token}`,
      "x-t3-orchestration-protocol": ORCHESTRATION_PROTOCOL,
    };
  }

  async post(path: string, body: unknown): Promise<unknown> {
    const res = await fetch(this.#url + path, {
      method: "POST",
      headers: { ...this.#headers, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const decoder = new TextDecoder();
    let text = "";
    for await (const part of res.body ?? []) {
      text += decoder.decode(part, { stream: true });
      if (text.length > MAX_BYTES) throw new EngineRefused("The engine's answer is too large.");
    }
    if (!res.ok)
      throw new EngineRefused(`The engine answered ${res.status}: ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : null;
  }

  async connect(): Promise<void> {
    const address = `${this.#url.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL}`;
    // Node's WebSocket takes headers; the standard type does not know.
    const socket = new WebSocket(address, { headers: this.#headers } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("The engine did not accept the connection."));
        socket.close();
      }, 15_000);
      socket.addEventListener("open", () => (clearTimeout(timer), resolve()));
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("The engine did not accept the connection."));
      });
    });
    this.#socket = socket;
    socket.addEventListener("message", ({ data }) => {
      if (this.#broken) return;
      try {
        this.#receive(String(data));
      } catch (error) {
        // An error that leaves this listener would end the node, and every job on it.
        this.#broken = new Error(`The engine sent what Shift cannot read: ${String(error)}`);
        socket.close();
      }
    });
    socket.addEventListener("close", () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      const waiting = [...this.#waiting.values()];
      this.#waiting.clear();
      for (const w of waiting) w.reject(new Error("The connection to the engine ended."));
      this.onClose(this.#broken);
    });
  }

  #send(message: unknown) {
    if (!this.#socket) throw new Error("The connection to the engine ended.");
    this.#socket.send(JSON.stringify(message));
  }

  #receive(data: string) {
    const frames = JSON.parse(data) as Frame | Frame[];
    for (const frame of Array.isArray(frames) ? frames : [frames]) {
      if (!("requestId" in frame)) continue;
      const waiting = this.#waiting.get(frame.requestId);
      if (!waiting) continue;
      if (frame._tag === "Chunk") {
        for (const value of frame.values) waiting.chunk(value);
        // The engine sends the next chunk after this.
        if (this.#socket) this.#send({ _tag: "Ack", requestId: frame.requestId });
      } else {
        const done = frame.exit._tag === "Success";
        this.#waiting.delete(frame.requestId);
        if (done) waiting.resolve((frame.exit as { value: unknown }).value);
        else
          waiting.reject(new EngineRefused(says(frame.exit) ?? "The engine refused the request."));
      }
    }
  }

  call(
    tag: string,
    payload: unknown,
    chunk: (value: unknown) => void = () => {},
  ): Promise<unknown> {
    const id = String(++this.#next);
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { chunk, resolve, reject });
      try {
        this.#send({ _tag: "Request", id, tag, payload, headers: [] });
      } catch (error) {
        this.#waiting.delete(id);
        reject(error as Error);
      }
    });
  }

  close(): void {
    this.onClose = () => {};
    this.#socket?.close();
  }
}
