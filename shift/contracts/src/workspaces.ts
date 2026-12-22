export type WorkspaceLink = { url: string };
export const maxFrame = 8 * 1024 * 1024;
/** Streams on one node's tunnel, and how many of them one person may have. */
export const maxStreams = 1024;
export const maxPersonStreams = 256;
export const windowBytes = 256 * 1024;
/** What may wait for a slow tunnel before its sources stop. */
export const maxQueued = maxFrame;
export type HeadersList = [string, string][];

export function frame(type: number, id: number, body: Buffer | string = "") {
  const data = Buffer.allocUnsafe(5 + Buffer.byteLength(body));
  data[0] = type;
  data.writeUInt32BE(id, 1);
  if (typeof body === "string") data.write(body, 5);
  else data.set(body, 5);
  return data;
}

// Credits are returned only after a downstream write completes. Each stream has its
// own window; one large WebSocket message may cross it, but never a second one.
export class Window {
  #pending = 0;
  #lengths: number[] = [];
  get full() {
    return this.#pending >= windowBytes || this.#lengths.length >= 64;
  }
  send(size: number) {
    this.#lengths.push(size);
    this.#pending += size;
  }
  ack() {
    const size = this.#lengths.shift();
    if (size === undefined) throw new Error("Unexpected acknowledgement");
    this.#pending -= size;
  }
}
