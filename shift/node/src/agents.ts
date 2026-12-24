import { readFile, rename, writeFile } from "node:fs/promises";
import type { AgentCopy, AgentOrder } from "@lictory/shift-contracts/agent-versions";
import type { CodingTool } from "@lictory/shift-contracts/profiles";
import { info, reason, warn } from "./log.ts";
import { Broken, nameOf, type AgentStore } from "./sandbox/agent-volumes.ts";

/** What could not be downloaded is tried again: soon after the first time, then after this long. */
const SOON_MS = 60_000;
const AGAIN_MS = 10 * SOON_MS;

/**
 * Keeps the versions of coding agents on this machine that the hub names, and no others. The hub decides
 * which one a job gets; here they only have to be there, whole, and stay while a job uses them.
 */
export class Agents {
  readonly #store: AgentStore;
  /** Lists the ones that are complete: a node that is killed leaves halves. */
  readonly #file: string;
  readonly #npmrc: string | undefined;
  readonly #inUse: () => Set<string>;
  readonly #changed: () => void;
  readonly #copies = new Map<string, AgentCopy & { notBefore?: number }>();
  #order: AgentOrder = { registry: "", versions: [] };
  /** Installing may take disk now. */
  #room = false;
  #working = false;
  constructor(input: {
    store: AgentStore;
    file: string;
    npmrc?: string | undefined;
    /** The names that jobs of this machine began with. */
    inUse: () => Set<string>;
    /** The hub should hear of it now. */
    changed: () => void;
  }) {
    this.#store = input.store;
    this.#file = input.file;
    this.#npmrc = input.npmrc;
    this.#inUse = input.inUse;
    this.#changed = input.changed;
  }

  async open(): Promise<void> {
    const known = await readFile(this.#file, "utf8").then(
      (text) => JSON.parse(text) as string[],
      (): string[] => [],
    );
    for (const name of await this.#store.list())
      if (known.includes(name)) this.#note(name, "ready");
      else await this.#store.remove(name);
    // One that is gone is installed again, and until then its name stands for a half.
    await this.#save();
  }
  #note(
    name: string,
    state: AgentCopy["state"],
    more: Partial<AgentCopy & { notBefore: number }> = {},
  ) {
    const [id, version] = name.split("@") as [CodingTool, string];
    this.#copies.set(name, { id, version, state, ...more });
  }
  async #save() {
    const ready = [...this.#copies].flatMap(([name, { state }]) => (state === "ready" ? name : []));
    await writeFile(`${this.#file}.new`, JSON.stringify(ready));
    await rename(`${this.#file}.new`, this.#file);
  }

  /** The one a job gets here now. Null: what the image brings. */
  current(id: CodingTool): { id: CodingTool; version: string } | null {
    const ready = [...this.#copies.values()].filter((c) => c.id === id && c.state === "ready");
    const wanted = this.#order.versions.filter((v) => v.id === id).map((v) => v.version);
    const { version } = ready.find((c) => wanted.includes(c.version)) ?? ready[0] ?? {};
    return version ? { id, version } : null;
  }
  get report(): AgentCopy[] {
    return [...this.#copies.values()].map(({ id, version, state, error, unreached }) => ({
      id,
      version,
      state,
      ...(error !== undefined && { error }),
      ...(unreached && { unreached }),
    }));
  }

  /** Takes the hub's list. */
  order(order: AgentOrder, room: boolean): void {
    this.#order = order;
    this.#room = room;
    if (this.#working) return;
    this.#working = true;
    void this.#work()
      .catch((error) => warn("Could not look after the coding agents", { error: reason(error) }))
      .finally(() => {
        this.#working = false;
        // A failure that is no longer asked about must not answer the next time somebody asks.
        if (this.#order !== order) this.order(this.#order, this.#room);
      });
  }
  async #work() {
    const there = new Set(await this.#store.list());
    let changed = false;
    // Somebody may have cleaned up Docker.
    for (const [name, { state }] of this.#copies)
      if (state === "ready" && !there.has(name)) changed = this.#copies.delete(name);
    const inUse = this.#inUse();
    const wanted = new Set(this.#order.versions.map(nameOf));
    for (const [name, copy] of this.#copies) {
      if (wanted.has(name) || inUse.has(name)) continue;
      if (copy.state === "ready" && !(await this.#store.remove(name))) continue;
      changed = this.#copies.delete(name);
      if (copy.state === "ready") info("Removed a coding agent", { agent: name });
    }
    if (changed) {
      await this.#save();
      this.#changed();
    }
    // The list may change while one is installed: always the first that is missing now.
    for (;;) {
      const next = this.#order.versions.find((v) => {
        const copy = this.#copies.get(nameOf(v));
        return !copy || (copy.unreached && performance.now() >= copy.notBefore!);
      });
      if (!next || !this.#room) break;
      const name = nameOf(next);
      const again = this.#copies.get(name)?.unreached;
      this.#note(name, "installing");
      this.#changed();
      const since = performance.now();
      try {
        const npmrc = this.#npmrc
          ? await readFile(this.#npmrc, "utf8").catch((cause: Error) => {
              throw new Error(`Cannot read SHIFT_NODE_NPMRC: ${cause.message}`);
            })
          : "";
        await this.#store.install(next, this.#order.registry, npmrc);
        this.#note(name, "ready");
        await this.#save();
        const seconds = Math.round((performance.now() - since) / 1000);
        info("Installed a coding agent", { agent: name, seconds });
      } catch (error) {
        this.#note(name, "failed", {
          error: reason(error).slice(0, 1000),
          ...(!(error instanceof Broken) && {
            unreached: true,
            notBefore: performance.now() + (again ? AGAIN_MS : SOON_MS),
          }),
        });
        warn("Could not install a coding agent", { agent: name, error: reason(error) });
      }
      this.#changed();
    }
  }
}
