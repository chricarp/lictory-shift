import { and, eq, sql } from "drizzle-orm";
import { boundEvent, eventLimits } from "@lictory/shift-contracts/events";
import { attempt, jobInput } from "../db/schema.ts";
import { actor, refresh } from "../domain/access.ts";
import { ShiftError, write, type Hub, type Write } from "../domain/core.ts";
import { addInput, lockJob, log, type JobRow } from "../domain/jobs.ts";
import { live, type authorize } from "./access.ts";
import { admit, type Deed } from "./policy.ts";

type Access = Awaited<ReturnType<typeof authorize>>;
type Outcome = (succeeded: boolean) => Promise<unknown>;
const refusal = "Shift sets this for the whole job. Change it there.";
/** Answers the hub waits for on one connection. An engine that never answers fills no memory. */
const maxAwaited = 128;

/**
 * Stands between a person's browser and the engine's calls. It refuses what is Shift's to decide, and
 * records what a person does before the engine hears of it: what cannot be recorded does not happen.
 */
export function gate(
  hub: Hub,
  access: Access,
  to: {
    engine: (data: Buffer, binary: boolean) => void;
    browser: (text: string) => void;
    /** Whether more may come, or an action is still being recorded. */
    busy: (busy: boolean) => void;
    fail: () => void;
  },
) {
  const outcomes = new Map<string, Outcome>();
  let terminal = false;
  let recording: Promise<void> | null = null;

  function sent(data: Buffer, binary: boolean) {
    const message = JSON.parse(data.toString());
    const deeds: { id: string; deed: Deed }[] = [];
    let changed = false;
    const items = (Array.isArray(message) ? message : [message]).filter((item) => {
      if (item?._tag !== "Request") return true;
      const admitted = admit(item.tag, item.payload);
      changed ||= !admitted || admitted.payload !== item.payload;
      if (!admitted) {
        const exit = { _tag: "Failure", cause: [{ _tag: "Die", defect: refusal }] };
        to.browser(JSON.stringify({ _tag: "Exit", requestId: item.id, exit }));
        return false;
      }
      item.payload = admitted.payload;
      const { deed } = admitted;
      // Once per connection: reattaching and every key press would drown the log.
      if (deed && !(deed.name === "terminal.open" && terminal)) {
        terminal ||= deed.name === "terminal.open";
        deeds.push({ id: String(item.id), deed });
      }
      return true;
    });
    const pass = () => {
      if (!items.length) return;
      if (!changed) return to.engine(data, binary);
      to.engine(Buffer.from(JSON.stringify(Array.isArray(message) ? items : items[0])), false);
    };
    if (!deeds.length && !recording) return pass();

    // Everything after it waits, so the engine sees what a person did in their order.
    to.busy(true);
    const mine = (recording ?? Promise.resolve())
      .then(async () => {
        for (const { id, deed } of deeds) {
          outcomes.set(id, await record(hub, access, deed));
          if (outcomes.size > maxAwaited) outcomes.delete(outcomes.keys().next().value!);
        }
        pass();
      })
      .catch(to.fail)
      .finally(() => {
        if (recording !== mine) return;
        recording = null;
        to.busy(false);
      });
    recording = mine;
  }

  function received(data: Buffer) {
    if (!outcomes.size || !data.includes('"Exit"')) return;
    let items;
    try {
      items = [JSON.parse(data.toString())].flat();
    } catch {
      return; // One part of a long answer. None of those that matter here are long.
    }
    for (const item of items) {
      if (item?._tag !== "Exit") continue;
      const id = String(item.requestId);
      const outcome = outcomes.get(id);
      outcomes.delete(id);
      outcome?.(item.exit?._tag === "Success").catch(() =>
        console.warn("Could not save how a workspace action ended."),
      );
    }
  }
  return { sent, received };
}

/** Writes to the job's log while this attempt is its newest, `before` a deed only if the person still may. */
const during = (
  hub: Hub,
  { binding, person }: Access,
  when: "before" | "after",
  run: (w: Write, row: JobRow) => Promise<void>,
) =>
  write(hub, person.organizationId, async (w) => {
    const now = when === "before" && (await refresh(w.tx, person));
    const row = await lockJob(w.tx, person.organizationId, binding.jobId);
    if (now) await live(w.tx, now, row.id);
    const [held] = await w.tx
      .select({ generation: attempt.generation })
      .from(attempt)
      .where(
        and(
          eq(attempt.id, binding.attemptId),
          eq(attempt.organizationId, person.organizationId),
          eq(attempt.jobId, row.id),
        ),
      );
    if (held?.generation !== row.generation)
      throw new ShiftError("conflict", "This attempt is over.");
    await run(w, row);
    await w.notify("job", row.id, row.projectId);
  });

/** Records what a person is about to do, if they still may. Returns what records how it ended. */
async function record(hub: Hub, access: Access, deed: Deed): Promise<Outcome> {
  const { binding } = access;
  const by = actor(access.person);
  const who = { id: by.id, name: by.name };
  const note = (w: Write, row: JobRow, itemId: string, status: string) =>
    log(w, row, [
      {
        type: "tool",
        data: boundEvent({ itemId, name: deed.name, input: deed.input, status, by: who }),
      },
    ]);

  if (!deed.message) {
    const itemId = crypto.randomUUID();
    await during(hub, access, "before", (w, row) => note(w, row, itemId, "running"));
    return (succeeded) =>
      during(hub, access, "after", (w, row) =>
        note(w, row, itemId, succeeded ? "completed" : "failed"),
      );
  }

  const { commandId, more } = deed.message;
  const text = (deed.message.text.trim() || "(No text)").slice(0, eventLimits.text);
  const mine = (row: JobRow) =>
    and(
      eq(jobInput.organizationId, row.organizationId),
      eq(jobInput.jobId, row.id),
      eq(jobInput.kind, "message"),
      sql`${jobInput.data}->>'workspaceCommand' = ${commandId}`,
      sql`${jobInput.data}->>'workspaceAttempt' = ${binding.attemptId}`,
    );
  await during(hub, access, "before", async (w, row) => {
    // The engine takes a command once, however often a browser that lost its connection sends it.
    const [already] = await w.tx
      .select({ seq: jobInput.seq })
      .from(jobInput)
      .where(mine(row))
      .limit(1);
    if (already) return;
    // Kept for the next attempt's handoff. `workspaceAttempt` says that this engine has it already.
    await addInput(
      w,
      row,
      "message",
      { text, from: by.name, workspaceAttempt: binding.attemptId, workspaceCommand: commandId },
      by,
    );
    await log(w, row, [{ type: "person_message", data: boundEvent({ text, by: who, ...more }) }]);
  });
  return async (succeeded) => {
    if (succeeded) return;
    await during(hub, access, "after", async (w, row) => {
      await w.tx.delete(jobInput).where(mine(row));
      await note(w, row, crypto.randomUUID(), "failed");
    });
  };
}
