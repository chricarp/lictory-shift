import { redactor } from "./redact.ts";

/** Everything this process must never print. Attempts add theirs. */
export const secrets = redactor();

export type Log = (message: string, data?: Record<string, unknown>) => void;

const line = (level: string, message: string, data: Record<string, unknown> = {}) =>
  `${JSON.stringify(secrets.deep({ level, time: new Date().toISOString(), message, ...data }))}\n`;
let silent = false;
/** For a command at a terminal, where only what it says itself counts. */
export const onlyWarn = () => void (silent = true);
export const info: Log = (message, data) =>
  void (silent || process.stdout.write(line("info", message, data)));
export const warn: Log = (message, data) => void process.stderr.write(line("warn", message, data));

export const reason = (error: unknown): string =>
  secrets.text(error instanceof Error ? error.message : String(error));
