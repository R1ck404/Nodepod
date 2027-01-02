import type { MemoryVolume } from "../memory-volume.js";
import type { ShellLimits } from "./shell-options.js";
import type { InputQueue } from "../helpers/input-queue.js";

/* ------------------------------------------------------------------ */
/*  Result & context                                                   */
/* ------------------------------------------------------------------ */

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** The command showed its outcome itself, in other words. */
  isShown?: boolean;
  /** What ended the program, if it didn't end itself. */
  signal?: string;
}

export type WriteOutput = (text: string) => void;

/** A program that a shell waits for. */
export interface RunningProgram {
  kill(signal?: string): boolean;
  /** For one in this process: whether it does something with a signal itself. */
  listensTo?(signal: string): boolean;
  ended?: Promise<{ signal?: string | null }>;
}

export interface ShellContext {
  cwd: string;
  env: Record<string, string>;
  volume: MemoryVolume;
  signal?: AbortSignal;
  limits?: ShellLimits;
  // the command's input from a pipe, a `<` redirect, `<<<` or a here-document
  stdin?: string;
  // without that: the input of the shell, if it isn't a terminal
  input?: InputQueue;
  // where a program that the shell waits for has to be, to get the signals meant for the shell
  programs?: Set<RunningProgram>;
  // the number of the shell, if it isn't the process's own
  shellPid?: number;
  // true when the command's stdout or stderr goes to a pipe, a file or a
  // command substitution rather than the terminal: a program writes it to
  // its result only, not to the terminal as it runs
  stdoutCaptured?: boolean;
  stderrCaptured?: boolean;
  // Shows output while the command runs, if anyone sees it then. It has to be
  // in the result as well: the shell shows what wasn't written here yet.
  writeStdout?: WriteOutput;
  writeStderr?: WriteOutput;
  // true inside a background job (`cmd &`): its processes don't hold the prompt or read the terminal
  background?: boolean;
  // run a sub-command through the shell (used by npm run, etc.)
  exec: (
    cmd: string,
    opts?: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<ShellResult>;
}

export interface ShellCommand {
  name: string;
  execute(args: string[], ctx: ShellContext): Promise<ShellResult>;
}

/* ------------------------------------------------------------------ */
/*  AST nodes                                                          */
/* ------------------------------------------------------------------ */

export interface RedirectNode {
  type:
    | "write"
    | "append"
    | "read"
    | "stderr-to-stdout"
    | "stdout-to-stderr"
    | "stderr-write"
    | "stderr-append";
  target: string; // file path (empty for 2>&1)
}

export interface CommandNode {
  kind: "command";
  args: string[];
  redirects: RedirectNode[];
  assignments: Record<string, string>; // KEY=value before the command
}

export interface PipelineNode {
  kind: "pipeline";
  commands: CommandNode[];
}

export type ListOperator = "&&" | "||" | ";";

export interface ListEntry {
  pipeline: PipelineNode;
  next?: ListOperator; // operator after this pipeline (undefined for last)
}

export interface ListNode {
  kind: "list";
  entries: ListEntry[];
}

/* ------------------------------------------------------------------ */
/*  Token types                                                        */
/* ------------------------------------------------------------------ */

export type TokenType =
  | "word"
  | "pipe"          // |
  | "and"           // &&
  | "or"            // ||
  | "semi"          // ;
  | "redirect-out"  // >
  | "redirect-app"  // >>
  | "redirect-in"   // <
  | "redirect-2to1" // 2>&1
  | "redirect-err"  // 2>
  | "redirect-err-app" // 2>>
  | "newline"
  | "eof";

export interface Token {
  type: TokenType;
  value: string;
}

export interface BuiltinFn {
  (args: string[], ctx: ShellContext, stdin?: string): Promise<ShellResult> | ShellResult;
  /** The same without the pauses, for a process that waits for it. */
  atOnce?(args: string[], ctx: ShellContext, stdin?: string): ShellResult;
}

/** Work that gives others their turn wherever it says `yield`. */
export type Steps<T> = Generator<void, T, void>;
