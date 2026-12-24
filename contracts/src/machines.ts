// Declared state machines. The hub refuses a step with `requireStep`, clients offer only what
// `allows` permits. Never compare a status literal to decide a transition anywhere else.

type Step<S extends string> = {
  from: readonly S[];
  /** Where it leads. Several when the caller's facts choose one. */
  to: readonly S[];
  /** Taken by the hub as a consequence of facts. Never offered to a person. */
  automatic?: true;
  refused: string;
};

export type Machine<S extends string, A extends string> = {
  name: string;
  states: readonly S[];
  steps: Readonly<Record<A, Step<S>>>;
  allows(state: S, step: A): boolean;
  /** Steps a person can take from this state. */
  available(state: S): A[];
  final: readonly S[];
};

export function machine<S extends string, A extends string>(
  name: string,
  states: readonly S[],
  steps: Record<A, Step<S>>,
): Machine<S, A> {
  const names = Object.keys(steps) as A[];
  return {
    name,
    states,
    steps,
    allows: (state, step) => steps[step].from.includes(state),
    available: (state) => names.filter((s) => !steps[s].automatic && steps[s].from.includes(state)),
    final: states.filter((s) => !names.some((n) => steps[n].from.includes(s))),
  };
}

export const jobStates = [
  "queued",
  "held",
  "assigned",
  "running",
  "waiting",
  "completed",
  "failed",
  "canceled",
] as const;
export type JobState = (typeof jobStates)[number];

/**
 * A job's execution. What became of its change (pull request, checks, merge) is `ChangeState`:
 * an agent that finished has claimed something, not proved it.
 */
export const jobMachine = machine("job", jobStates, {
  runNext: { from: ["queued"], to: ["queued"], refused: "Only a queued job can move ahead." },
  hold: { from: ["queued"], to: ["held"], refused: "Only a queued job can be held." },
  resume: { from: ["held"], to: ["queued"], refused: "This job is not held." },
  assign: {
    from: ["queued"],
    to: ["assigned"],
    automatic: true,
    refused: "This job is not queued.",
  },
  start: {
    from: ["assigned"],
    to: ["running"],
    automatic: true,
    refused: "This job is not assigned.",
  },
  wait: {
    from: ["running"],
    to: ["waiting"],
    automatic: true,
    refused: "This job is not running.",
  },
  proceed: {
    from: ["waiting"],
    to: ["running"],
    automatic: true,
    refused: "This job is not waiting.",
  },
  // From `assigned` it can only fail: its workspace could not be prepared.
  finish: {
    from: ["assigned", "running", "waiting"],
    to: ["completed", "failed"],
    automatic: true,
    refused: "This job is not running.",
  },
  // A node that was away comes back with the work, and nobody else has begun.
  readopt: {
    from: ["queued", "waiting"],
    to: ["assigned", "running", "waiting"],
    automatic: true,
    refused: "This job is not queued.",
  },
  // The node disappeared, or handed the job back.
  requeue: {
    from: ["assigned", "running", "waiting"],
    to: ["queued", "failed", "held"],
    automatic: true,
    refused: "This job has no machine.",
  },
  // Red checks or requested changes send the agent back to the same branch.
  followUp: {
    from: ["completed"],
    to: ["queued"],
    refused: "Only a finished job can be sent back.",
  },
  retry: {
    from: ["failed", "canceled"],
    to: ["queued"],
    refused: "Only a failed or canceled job can be retried.",
  },
  // Something new came after it failed: the branch moved, a person's commit, the label once more.
  revive: {
    from: ["failed"],
    to: ["queued"],
    automatic: true,
    refused: "This job did not fail.",
  },
  // The agent is done, and its work goes to the host once more.
  publish: {
    from: ["completed", "failed"],
    to: ["queued"],
    refused: "This job has nothing left to publish.",
  },
  message: {
    from: ["queued", "held", "assigned", "running", "waiting"],
    to: jobStates,
    refused: "This job has ended. Send it back instead.",
  },
  interrupt: {
    from: ["assigned", "running", "waiting"],
    to: ["assigned", "running", "waiting"],
    refused: "Only a running job can be interrupted.",
  },
  // Any job can stay open for more messages, or go back to ending by itself.
  keepOpen: {
    from: ["queued", "held", "assigned", "running", "waiting"],
    to: jobStates,
    refused: "This job has ended. Send it back instead.",
  },
  cancel: {
    from: ["queued", "held", "assigned", "running", "waiting"],
    to: ["canceled"],
    refused: "This job has already ended.",
  },
});

export const attemptStates = [
  "assigned",
  "running",
  "waiting",
  "completed",
  "failed",
  "canceled",
  "lost",
  "released",
] as const;
export type AttemptState = (typeof attemptStates)[number];
export const liveAttemptStates = [
  "assigned",
  "running",
  "waiting",
] as const satisfies readonly AttemptState[];

export const changeStates = ["none", "pushed", "open", "merging", "merged", "closed"] as const;
export type ChangeState = (typeof changeStates)[number];
export const changeMachine = machine("change", changeStates, {
  push: {
    from: ["none", "pushed", "open", "closed"],
    to: ["pushed", "open"],
    automatic: true,
    refused: "This change can no longer be pushed.",
  },
  open: {
    from: ["pushed", "closed"],
    to: ["open"],
    automatic: true,
    refused: "There is no pushed branch to open.",
  },
  requestMerge: {
    from: ["open"],
    to: ["merging"],
    refused: "Only an open pull request can be merged.",
  },
  mergeRefused: {
    from: ["merging"],
    to: ["open"],
    automatic: true,
    refused: "No merge is in progress.",
  },
  merged: {
    from: ["open", "merging", "pushed", "closed"],
    to: ["merged"],
    automatic: true,
    refused: "This change is not open.",
  },
  close: {
    from: ["open", "merging", "pushed"],
    to: ["closed"],
    automatic: true,
    refused: "This change is not open.",
  },
});

export const requestStates = ["open", "answered", "expired"] as const;
export type RequestState = (typeof requestStates)[number];
export const requestMachine = machine("request", requestStates, {
  answer: {
    from: ["open"],
    to: ["answered"],
    refused: "This request was already answered or has expired.",
  },
  expire: { from: ["open"], to: ["expired"], automatic: true, refused: "This request is closed." },
  // The answer never reached the agent.
  reopen: {
    from: ["answered"],
    to: ["open"],
    automatic: true,
    refused: "This request is not answered.",
  },
});

export const nodeStates = ["active", "draining", "quarantined", "removed"] as const;
export type NodeState = (typeof nodeStates)[number];
export const nodeMachine = machine("node", nodeStates, {
  drain: { from: ["active"], to: ["draining"], refused: "Only an active machine can be drained." },
  resume: {
    from: ["draining", "quarantined"],
    to: ["active"],
    refused: "This machine already takes work.",
  },
  quarantine: {
    from: ["active", "draining"],
    to: ["quarantined"],
    refused: "This machine is already out of service.",
  },
  remove: {
    from: ["active", "draining", "quarantined"],
    to: ["removed"],
    refused: "This machine was already removed.",
  },
});
