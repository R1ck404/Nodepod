// The signals processes send each other.

import { SIGNALS } from "../constants/system.js";
import type { RunningProgram } from "../shell/shell-types.js";
import { nodeError } from "./argument-errors.js";

const numbers = SIGNALS as Record<string, number>;
const names = new Map<number, string>();
for (const name of Object.keys(numbers)) {
  // (SIGIOT is SIGABRT, and SIGPOLL is SIGIO: the first one counts)
  if (!names.has(numbers[name])) names.set(numbers[name], name);
}

/** `SIGTERM` for 15, "sigterm" and "SIGTERM". Anything else gives an error, as in Node. */
export function requireSignalName(signal: unknown): string {
  const name = typeof signal === "number"
    ? names.get(signal)
    : typeof signal === "string" && numbers[signal.toUpperCase()] !== undefined ? signal.toUpperCase() : undefined;
  if (!name) throw nodeError(TypeError, "ERR_UNKNOWN_SIGNAL", `Unknown signal: ${String(signal)}`);
  return name;
}

export const signalNumber = (name: string): number => numbers[name] ?? 0;
export const signalName = (number: number): string | null => names.get(number) ?? null;

/** The exit code a shell reports for a program that a signal ended. */
export const signalExitCode = (name: string): number => 128 + signalNumber(name);

/** Why an AbortSignal stops a program: it got a signal. */
export class SignalReason extends Error {
  /** `isForced`: whoever runs all processes sent it, to this one and its children. It has to end. */
  constructor(readonly signal: string, readonly isForced = false) {
    super(signal);
  }
}

const HARMLESS = new Set(["SIGCHLD", "SIGCONT", "SIGURG", "SIGWINCH", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU"]);

/** Whether a signal ends a process that doesn't listen for it. (None can be stopped for a while here.) */
export const endsProcess = (name: string): boolean => !HARMLESS.has(name);

/**
 * A shell gets a signal. That is for the programs it waits for, which may
 * listen to it. If one of them ends by it, or there is none, so does the shell.
 */
export function signalPrograms(programs: Set<RunningProgram>, signal: string, end: (signal: string) => void): void {
  if (signal === "SIGKILL" || !programs.size) {
    if (endsProcess(signal)) end(signal);
    return;
  }
  for (const program of [...programs]) {
    program.kill(signal);
    program.ended?.then((result) => result.signal && end(result.signal), () => {});
  }
}
