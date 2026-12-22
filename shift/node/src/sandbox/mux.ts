import { Duplex, type Readable, type Writable } from "node:stream";

// Many connections over one pair of pipes: the leash's standard input and output. It needs no port, no
// network and no shared file, so it works the same with every container runtime. Both ends run this file;
// the one in the sandbox is not trusted, so every bound is checked by whoever receives.

const CONTROL = 0;
const OPEN = 1;
const DATA = 2;
const END = 3;
const RESET = 4;
const CREDIT = 5;
const HEAD = 9;
const PIECE = 64 * 1024;
/** What one connection may have on its way without the other side having read it. */
const WINDOW = 256 * 1024;
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_STREAMS = 1024;
/** Frames the other side has not taken. More than all streams need: it makes us answer and does not listen. */
const MAX_PENDING = 100_000;

class Stream extends Duplex {
  readonly #mux: Mux;
  readonly #id: number;
  #credit = WINDOW;
  #unread = 0;
  #room = WINDOW;
  #blocked: (() => void) | null = null;
  /** The other side has said everything. What it says after that is only that it is gone. */
  #ended = false;
  #gone = false;

  constructor(mux: Mux, id: number) {
    super({ allowHalfOpen: true, highWaterMark: PIECE });
    this.#mux = mux;
    this.#id = id;
  }
  override _write(chunk: Buffer, _: BufferEncoding, done: (error?: Error | null) => void): void {
    if (!chunk.length || this.#gone) return done();
    if (this.#credit <= 0) {
      this.#blocked = () => this._write(chunk, _, done);
      return;
    }
    const piece = chunk.subarray(0, Math.min(PIECE, this.#credit));
    this.#credit -= piece.length;
    this.#mux.frame(DATA, this.#id, piece, () => {
      if (piece.length === chunk.length) done();
      else if (!this.destroyed) this._write(chunk.subarray(piece.length), _, done);
    });
  }
  override _final(done: () => void): void {
    this.#mux.frame(END, this.#id, null, () => done());
  }
  override _read(): void {
    if (!this.#unread) return;
    const read = Buffer.alloc(4);
    read.writeUInt32BE(this.#unread);
    this.#room += this.#unread;
    this.#unread = 0;
    this.#mux.frame(CREDIT, this.#id, read);
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.#blocked = null;
    // Also after a clean end, so the other side forgets the stream too.
    this.#mux.forget(this.#id);
    done(error);
  }
  receive(type: number, data: Buffer): void {
    if (type === DATA) {
      this.#room -= data.length;
      if (this.#room < 0) return void this.destroy(new Error("The other side sent too much."));
      this.#unread += data.length;
      this.push(data);
    } else if (type === END) {
      this.#ended = true;
      this.push(null);
    } else if (type === RESET) {
      if (!this.#ended) return void this.destroy();
      // What it sent is still to be read here; what we send nobody reads.
      this.#gone = true;
      this.#resume();
    } else if (type === CREDIT && data.length === 4) {
      this.#credit = Math.min(WINDOW, this.#credit + data.readUInt32BE());
      this.#resume();
    }
  }
  #resume() {
    const blocked = this.#blocked;
    this.#blocked = null;
    blocked?.();
  }
}

export class Mux {
  readonly #output: Writable;
  readonly #streams = new Map<number, Stream>();
  readonly #parity: number;
  #next: number;
  #pending = 0;
  /** The other side opened a connection. */
  onStream: (to: string, stream: Duplex) => void = (_, stream) => stream.destroy();
  onControl: (message: Record<string, unknown>) => void = () => {};
  /** The other side broke the protocol. */
  onBroken: () => void = () => {};

  constructor(input: Readable, output: Writable, side: "supervisor" | "sandbox") {
    this.#output = output;
    this.#parity = side === "supervisor" ? 1 : 0;
    this.#next = this.#parity + 2;
    let rest: Buffer[] = [];
    let size = 0;
    /** Bytes until there is something to do. Looking at every byte of a slow frame would cost its square. */
    let need = HEAD;
    input.on("data", (chunk: Buffer) => {
      rest.push(chunk);
      size += chunk.length;
      if (size < need) return;
      need = HEAD;
      let all = rest.length === 1 ? chunk : Buffer.concat(rest);
      while (all.length >= HEAD) {
        const length = all.readUInt32BE(0);
        if (length > MAX_FRAME) return this.onBroken();
        if (all.length < HEAD + length) {
          need = HEAD + length;
          break;
        }
        this.#take(all[4]!, all.readUInt32BE(5), all.subarray(HEAD, HEAD + length));
        all = all.subarray(HEAD + length);
      }
      rest = all.length ? [all] : [];
      size = all.length;
    });
    const over = () => {
      for (const stream of this.#streams.values()) stream.destroy();
    };
    input.once("close", over);
    output.once("close", over);
  }

  #take(type: number, id: number, data: Buffer) {
    try {
      if (type === CONTROL) return this.onControl(JSON.parse(data.toString()));
      if (type !== OPEN) return this.#streams.get(id)?.receive(type, data);
      if (id % 2 === this.#parity || this.#streams.has(id) || this.#streams.size >= MAX_STREAMS)
        return this.frame(RESET, id);
      const stream = this.#make(id);
      this.onStream(data.toString(), stream);
    } catch {
      this.onBroken();
    }
  }
  #make(id: number) {
    const stream = new Stream(this, id);
    // Whoever uses it hears of an error too; without anyone listening it must not end the process.
    stream.on("error", () => {});
    this.#streams.set(id, stream);
    return stream;
  }

  open(to: string): Duplex {
    const id = this.#next;
    this.#next += 2;
    const stream = this.#make(id);
    this.frame(OPEN, id, Buffer.from(to));
    return stream;
  }
  control(message: object): void {
    this.frame(CONTROL, 0, Buffer.from(JSON.stringify(message)));
  }
  forget(id: number): void {
    if (this.#streams.delete(id)) this.frame(RESET, id);
  }
  frame(type: number, id: number, data: Buffer | null = null, done?: () => void): void {
    if (this.#output.destroyed || this.#output.writableEnded) return done?.();
    const head = Buffer.allocUnsafe(HEAD);
    head.writeUInt32BE(data?.length ?? 0, 0);
    head[4] = type;
    head.writeUInt32BE(id, 5);
    if (++this.#pending > MAX_PENDING) return this.onBroken();
    const sent = () => (this.#pending--, done?.());
    this.#output.cork();
    this.#output.write(head, data ? undefined : sent);
    if (data) this.#output.write(data, sent);
    // At once: a frame waits for nobody.
    this.#output.uncork();
  }
}
