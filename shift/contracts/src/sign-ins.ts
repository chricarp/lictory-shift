import { z } from "zod";
import type { CodingTool } from "./profiles.ts";

// A plan is signed in on each machine by itself. The login stays there: the hub knows of it only
// what is here.

/**
 * `checking`: nobody knows yet whether it still works, and no job gets it. `ended` is final: only a
 * person can sign in again.
 */
export const signInStates = ["signed_in", "checking", "ended"] as const;
export type SignInState = (typeof signInStates)[number];

const line = (max: number) =>
  z
    .string()
    .max(max)
    // oxlint-disable-next-line no-control-regex
    .regex(/^[^\u0000-\u001f\u007f]*$/);
/** What a machine says about one of its sign-ins. */
export const signInReport = z.object({
  connectionId: z.string().max(100),
  /** Another for every time somebody signs in. */
  serial: z.string().max(64),
  state: z.enum(signInStates),
  /** As whom, in the program's own words. */
  account: line(200).nullable(),
  /** Until when, if the program says. */
  until: z.iso.datetime().nullable(),
  problem: line(300).nullable(),
  checkedAt: z.iso.datetime().nullable(),
});
export type SignInReport = z.infer<typeof signInReport>;

/** A plan and where it is signed in, for whoever may see it. */
export type PlanView = {
  id: string;
  name: string;
  tool: CodingTool;
  /** Null: the company's. */
  owner: { id: string; name: string } | null;
  /** The reader may sign in, and out. */
  yours: boolean;
  /** For whoever may sign in, every machine with its agent. For others, where it is signed in. */
  machines: MachineSignIn[];
};
export type MachineSignIn = {
  id: string;
  name: string;
  online: boolean;
  /** `none`: not signed in there. */
  state: SignInState | "none";
  /** It ends within a week. */
  soon: boolean;
  /** Somebody signed out, and the machine has not heard of it yet. */
  leaving: boolean;
  account: string | null;
  until: string | null;
  problem: string | null;
  checkedAt: string | null;
};
export const SOON_DAYS = 7;

/** A sign-in that nobody finished ends by itself. */
export const SIGN_IN_MINUTES = 15;
export const signInTerminal = { cols: 100, rows: 30 } as const;
/** What the hub asks a machine for with a `signIn` frame. Then bytes go both ways. */
export const signInOpen = z.object({
  connectionId: z.string().max(100),
  tool: z.enum(["claude", "codex", "copilot"]),
});
/** The last thing a machine says there, as text. It comes from the machine's own check, not from the terminal. */
export const signInResult = z.object({
  account: z.string().nullable(),
  problem: z.string().nullable(),
});
export type SignInResult = z.infer<typeof signInResult>;
/** The console's way to that terminal, a WebSocket. */
export const signInPath = (connectionId: string, machineId: string) =>
  `/api/v1/sign-ins/${connectionId}/${machineId}/terminal`;
/** Where the console opens the dialog for one plan, at one machine or the first that lacks it. */
export const signInLink = (connectionId: string, machineId?: string) =>
  `/machines/agents?plan=${connectionId}${machineId ? `&machine=${machineId}` : ""}`;
