import { z } from "zod";
import { harness, modelWires, runtimeModes } from "./profiles.ts";
import { nodeEvent, eventLimits, storable, usage } from "./events.ts";

// The node protocol. Outbound from the node only: HTTPS requests with its credential, long polls
// for work and steering, one WebSocket for live workspaces. Every write about an attempt carries
// the lease token of the claim that produced it, so a node that lost its lease can change nothing.

export const NODE_PROTOCOL = 1;
export const NODE_API = "/node/v1";
export const HEARTBEAT_SECONDS = 15;
export const LEASE_SECONDS = 90;
export const ONLINE_SECONDS = 45;
export const MAX_POLL_SECONDS = 25;

const said = (max: number) => z.string().max(max).transform(storable);

export const isolations = ["container", "process"] as const;
export type Isolation = (typeof isolations)[number];

export const machineReport = z.object({
  protocol: z.literal(NODE_PROTOCOL),
  version: z.string().max(80),
  engineVersion: z.string().max(80),
  hostname: z.string().max(200),
  os: z.string().max(40),
  arch: z.string().max(40),
  cpus: z.number().int().positive(),
  memoryMb: z.number().int().positive(),
  freeMemoryMb: z.number().int().nonnegative(),
  freeDiskMb: z.number().int().nonnegative(),
  slots: z.number().int().min(1).max(128),
  isolation: z.enum(isolations),
  harnesses: z.array(z.object({ id: harness, version: z.string().max(80).nullable() })).max(20),
  /** The node may be told to take the hub's version. */
  updates: z.boolean().optional(),
  /** The version it is on its way to. The hub writes it too, when it gives the node its turn. */
  updating: z.string().max(80).nullish(),
  /** A version that did not come up here. The node went back to the one before. */
  updateFailed: z.string().max(80).nullish(),
});
export type MachineReport = z.infer<typeof machineReport>;

export const enrollRequest = z.object({
  token: z.string().min(20).max(200),
  name: z.string().trim().min(1).max(80),
  machine: machineReport,
});
export const enrollResponse = z.object({
  nodeId: z.string(),
  credential: z.string(),
  organization: z.string(),
  pool: z.string(),
});

export const heartbeatRequest = z.object({
  machine: machineReport,
  attempts: z.array(z.object({ attemptId: z.string(), leaseToken: z.string() })).max(128),
  lastError: z
    .object({ message: said(1000), at: z.iso.datetime() })
    .nullable()
    .default(null),
});
export const heartbeatResponse = z.object({
  /** False: finish what runs and take nothing new. */
  acceptsWork: z.boolean(),
  /** How long this heartbeat keeps its attempts. Absent: `LEASE_SECONDS`. */
  leaseSeconds: z.number().int().positive().optional(),
  attempts: z.array(z.object({ attemptId: z.string(), held: z.boolean() })),
  /** It is this node's turn to take the hub's version. */
  update: z.object({ version: z.string(), sha256: z.string() }).optional(),
});

export const claimRequest = z.object({
  wait: z.number().int().min(0).max(MAX_POLL_SECONDS).default(MAX_POLL_SECONDS),
  freeSlots: z.number().int().min(0).max(128),
});

export const assignment = z.object({
  attemptId: z.string(),
  leaseToken: z.string(),
  generation: z.number().int().positive(),
  job: z.object({
    /** A review must never checkpoint or publish. The prompt includes the immutable diff. */
    readOnly: z.boolean().optional(),
    /** Refuse a review checkout if the branch has moved. */
    reviewHeadSha: z.string().optional(),
    id: z.string(),
    name: z.string(),
    title: z.string(),
    /** The first message of the engine's thread, complete: project instructions, task, handoff. */
    prompt: z.string(),
    interactive: z.boolean(),
    url: z.string(),
  }),
  repository: z.object({
    /** The same for every attempt on this repository, for the node's copy of it. `cloneUrl` may differ. */
    key: z.string().optional(),
    cloneUrl: z.string(),
    baseBranch: z.string(),
    branch: z.string(),
    /** Start here instead of the base branch: what an earlier attempt left on the host. */
    resumeRef: z.string().nullable(),
    setupCommand: z.string().nullable(),
  }),
  profile: z.object({
    harness,
    model: z.string().nullable(),
    options: z.record(z.string(), z.union([z.string(), z.boolean()])),
    runtimeMode: z.enum(runtimeModes),
    command: z.array(z.string()).nullable(),
    /** The hub's model gateway for this attempt. Null: the harness signs in by itself. */
    gateway: z
      .object({ baseUrl: z.string(), key: z.string(), wires: z.array(z.enum(modelWires)) })
      .nullable(),
    /** What the harness itself needs to sign in without the gateway. Reaches the engine, so never anything else. */
    environment: z.record(z.string(), z.string()),
  }),
  /** The project's own list of reachable hosts, inside what the node allows. Null: no list of its own. */
  allowedHosts: z.array(z.string()).nullable().default(null),
  /** Steering after this sequence belongs to this attempt. */
  inputCursor: z.number().int().nonnegative(),
  deadline: z.iso.datetime(),
  /** The same as a length of time: the machine's clock may be wrong. */
  maxSeconds: z.number().int().positive(),
});
export type Assignment = z.infer<typeof assignment>;
export const claimResponse = z.object({ assignment: assignment.nullable() });

const leased = z.object({ leaseToken: z.string().min(1).max(200) });
export const startRequest = leased.extend({ baseSha: z.string().regex(/^[0-9a-f]{40,64}$/) });
/** A short-lived credential for this repository only. Held by the node's supervisor, never by the engine. */
export const gitCredentialRequest = leased.extend({ purpose: z.enum(["read", "publish"]) });
export const gitCredentialResponse = z
  .object({ username: z.string(), password: z.string(), expiresAt: z.iso.datetime().nullable() })
  .nullable();

export const eventsRequest = leased.extend({
  events: z.array(nodeEvent).min(1).max(eventLimits.batch),
  usage: usage.optional(),
});
export const eventsResponse = z.object({ acked: z.number().int().nonnegative() });

export const jobInput = z.discriminatedUnion("kind", [
  z.object({
    seq: z.number().int().positive(),
    kind: z.literal("message"),
    text: z.string(),
    from: z.string(),
  }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("interrupt") }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("finish") }),
  z.object({
    seq: z.number().int().positive(),
    kind: z.literal("answer"),
    requestId: z.string(),
    decision: z.enum(["approve", "deny", "answer"]),
    optionId: z.string().nullable(),
    text: z.string().nullable(),
  }),
]);
export type JobInput = z.infer<typeof jobInput>;
export const inputsRequest = leased.extend({
  after: z.number().int().nonnegative(),
  wait: z.number().int().min(0).max(MAX_POLL_SECONDS).default(MAX_POLL_SECONDS),
});
export const inputsResponse = z.object({ inputs: z.array(jobInput) });

export const finishRequest = leased.extend({
  outcome: z.enum(["completed", "failed"]),
  summary: said(eventLimits.text).nullable(),
  error: said(4000).nullable(),
  /** The branch the supervisor pushed. Null: the agent changed nothing. */
  pushed: z
    .object({
      branch: z.string().max(250),
      headSha: z.string().regex(/^[0-9a-f]{40,64}$/),
      files: z.array(z.string().max(1000)).max(3000),
    })
    .nullable(),
  lastSeq: z.number().int().nonnegative(),
  usage: usage.nullable(),
});
export const releaseRequest = leased.extend({
  reason: said(400),
  /** An operator or an update took the node away. That says nothing against the job. */
  planned: z.boolean().optional(),
  lastSeq: z.number().int().nonnegative(),
});

export const protocolErrors = [
  "unauthorized",
  "lease_lost",
  "sequence_gap",
  "invalid",
  "conflict",
  "rate_limited",
  "unavailable",
] as const;
export type ProtocolErrorKind = (typeof protocolErrors)[number];

/**
 * Frames on `/node/v1/tunnel`. Each stream is one HTTP request or WebSocket to one attempt's engine.
 * A frame is: 1 byte type, 4 bytes big-endian stream id, payload.
 */
export const tunnelFrames = {
  open: 1,
  head: 2,
  data: 3,
  text: 4,
  end: 5,
  reset: 6,
  ack: 7,
  ready: 8,
} as const;
export const tunnelOpen = z.object({
  browser: z.string().length(64),
  attemptId: z.string(),
  method: z.string(),
  path: z.string(),
  headers: z.array(z.tuple([z.string(), z.string()])),
  websocket: z.boolean(),
});
export const tunnelHead = z.object({
  status: z.number().int(),
  headers: z.array(z.tuple([z.string(), z.string()])),
});
