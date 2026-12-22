const text = (value: unknown): string => (typeof value === "string" ? value : "");

const words: Record<string, string> = {
  "message.dispatch": "sent a message",
  "queued-run.edit": "changed a queued message",
  "queued-run.cancel": "removed a queued message",
  "queued-run.reorder": "reordered the queued messages",
  "queued-run.start": "sent a queued message now",
  "queued-message.promote-to-steer": "sent a queued message now",
  "queue.resume": "resumed the queued messages",
  "checkpoint.rollback": "went back to an earlier state",
  "run.interrupt": "interrupted the agent",
  "subagent.stop": "stopped a subagent",
  "orchestration.stopWorkflow": "stopped a workflow",
  "thread.interaction-mode.set": "changed the agent's mode",
  "thread.metadata.update": "renamed the conversation",
  "thread.user-input.dismiss": "dismissed a question",
  "terminal.open": "opened a terminal",
  "terminal.close": "closed a terminal",
  "projects.writeFile": "edited",
};
const decisions: Record<string, string> = {
  accept: "allowed a request once",
  acceptForSession: "allowed a request and more like it",
  acceptAlways: "allowed a request and more like it",
  decline: "denied a request",
  cancel: "canceled a request",
};

/** What somebody did in a job's workspace, after their name. `about`: a path or their own words. */
export function deedOf(name: string, input: unknown): { did: string; about: string | null } {
  const {
    decision,
    answers,
    feedback,
    path,
    title,
    text: said,
  } = (input ?? {}) as Record<string, unknown>;
  const about = [path, title, said, feedback].map(text).find(Boolean) ?? null;
  if (name === "runtime-request.respond")
    return {
      did:
        decisions[text(decision)] ??
        (answers === undefined ? "answered a request" : "answered a question"),
      about,
    };
  // The engine learns new actions before this list does.
  return { did: words[name] ?? `used ${name}`, about };
}
