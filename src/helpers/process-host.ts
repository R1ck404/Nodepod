// How child_process starts programs here: in a worker of their own, or in a
// shell that runs in this process. (What programs see of it is in child-process.ts.)

import { MOCK_IDS, MOCK_PROCESS, NPM_REGISTRY_URL_SLASH, VERSIONS } from "../constants/config.js";
import type { MemoryVolume } from "../memory-volume.js";
import { Buffer } from "../polyfills/buffer.js";
import { parseNodeArguments } from "../shell/commands/node-arguments.js";
import { shellCommandFromArgv } from "../shell/shell-helpers.js";
import type { NodepodShell } from "../shell/shell-interpreter.js";
import type { Program, ProgramError } from "../shell/shell-programs.js";
import { canonicalVirtualCommandName } from "../shell/shell-stream-commands.js";
import type { RunningProgram, ShellResult } from "../shell/shell-types.js";
import type { SyncChannelWorker } from "../threading/sync-channel.js";
import type { StreamMode, WorkerToMain_SpawnSync } from "../threading/worker-protocol.js";
import { bytesToText, textToBytes } from "./byte-text.js";
import type {
  ProcessEvents, ProcessHost, ProcessOptions, RunningProcess, Stdio, SyncOutcome,
} from "./child-process.js";
import { answerGitQuery } from "./git-queries.js";
import { InputQueue } from "./input-queue.js";
import type { IpcSerialization } from "./ipc-channel.js";
import { nextTick } from "./next-tick.js";
import type { OpenFiles } from "./open-files.js";
import { PidRange } from "./process-ids.js";
import { signalPrograms, SignalReason } from "./signals.js";

export interface SpawnChildOptions {
  /** Its number, which the process that starts it hands out. */
  pid?: number;
  cwd?: string;
  env?: Record<string, string>;
  /** Per stream: whether it is this process's own. That way the child has a terminal if this one has. */
  stdio?: "pipe" | "inherit" | StreamMode[];
  /** All of its stdin, when that is known already. */
  input?: string;
  /** Files that get its output, by stream. */
  files?: Record<number, string>;
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  /** Node's own options, already parsed, for a child that runs a file. */
  execArgv?: string[];
  /** The name it was started by, if that isn't "node". */
  argv0?: string;
  /** Started by a background job: the shell's line doesn't wait for it. */
  background?: boolean;
  /** This process can end before it. */
  detached?: boolean;
  /** The process that started it, if that is a shell inside this one. */
  parentPid?: number;
  ipc?: IpcSerialization;
  onMessage?: (message: unknown) => void;
  onDisconnect?: () => void;
}

/** A child that runs: a promise for how it ended. Output comes while it runs. */
export type SpawnChildOperation = Promise<{
  pid: number;
  exitCode: number;
  /** What ended it, if it didn't end itself. */
  signal?: string | null;
  stdout: string;
  stderr: string;
}> & {
  kill?(signal?: string, options?: { group?: boolean }): boolean;
  writeStdin?(text: string): void;
  endStdin?(): void;
  send?(message: unknown): void;
  disconnect?(): void;
};

export type SpawnChildCallback = (command: string, args: string[], opts?: SpawnChildOptions) => SpawnChildOperation;

/** What the host needs of the process it is in. */
export interface HostProcess {
  readonly shell: NodepodShell | null;
  readonly volume: MemoryVolume | null;
  /** Starts a worker, if there are any. */
  readonly spawnChild: SpawnChildCallback | null;
  /** To wait for a worker, if that is possible. */
  readonly syncChannel: SyncChannelWorker | null;
  /** After waiting: gets the files that others changed meanwhile. */
  readonly catchUp: (() => void) | null;
  /** What the program has open. */
  readonly files: OpenFiles | null;
  /** Tells others that a shell runs in this process, or no longer does. */
  readonly announceShell: ((pid: number, command: string | null) => void) | null;
  /** Writes to this process's stdout (1) or stderr (2). */
  write(fd: number, text: string): void;
  /** Makes a file of code for `node -e` and `node -p`. */
  stageCode(code: string, prints: boolean): string;
  unstageCode(path: string): void;
}

const NO_SHELL = "[Nodepod] child processes require a shell. Call initShellExec() first.";
const NO_WAITING =
  "[Nodepod] execSync and spawnSync need SharedArrayBuffer. " +
  "Enable COOP/COEP headers, or drop `enableSharedArrayBuffer: false` from NodepodOptions.";
const NO_FORK = "[Nodepod] fork requires worker mode.";

/**
 * TypeScript 7's `tsc.js` is a launcher for a compiler that is a program for
 * the processor, which can't run here. Saying so is better than "not found".
 */
export function getUnsupportedNativeExecutableMessage(command: string): string | null {
  const path = command.replace(/\\/g, "/");
  const isCompiler =
    /\/node_modules\/typescript\/(?:lib\/)?tsc(?:\.exe)?$/i.test(path) ||
    /\/node_modules\/@typescript\/typescript-[^/]+\/(?:bin|lib)\/tsc(?:\.exe)?$/i.test(path);
  if (!isCompiler) return null;
  return (
    "[Nodepod] TypeScript 7+ requires a native compiler executable that " +
    "cannot run in the browser. Pin `typescript` to 5.9.x (or use an " +
    "explicitly browser-compatible compiler); Nodepod does not rewrite " +
    "package versions automatically."
  );
}

/** Only root can start a program as another user. */
const isSomeoneElse = ({ uid, gid }: ProcessOptions): boolean =>
  (uid ?? MOCK_IDS.UID) !== MOCK_IDS.UID || (gid ?? MOCK_IDS.GID) !== MOCK_IDS.GID;

/** Where a stream of a child goes. */
interface Outlet {
  mode: StreamMode;
  write: ((text: string) => void) | null;
  /** For a file: whoever runs the child writes to it, as this process can end before. */
  path?: string;
}

const NOWHERE: Outlet = { mode: "ignore", write: null };

/** What starting a program comes down to. */
interface Plan {
  command: string;
  args: string[];
  execArgv?: string[];
  argv0?: string;
  /** Once it has ended. */
  cleanup?: () => void;
}

let nextRequestId = 1;

export class WorkerHost implements ProcessHost {
  private pids = new PidRange(1000);
  private running = new Set<number>();

  constructor(private readonly self: HostProcess) {}

  /** The numbers that this process gives to its children. */
  setPids(first: number): void {
    this.pids = new PidRange(first);
  }

  /** A number for a child, until it has ended. */
  takePid(): number {
    const pid = this.pids.take((taken) => this.running.has(taken));
    this.running.add(pid);
    return pid;
  }

  release(pid: number): void {
    this.running.delete(pid);
  }

  // While this process goes on

  start(options: ProcessOptions, events: ProcessEvents): RunningProcess | string {
    const { shell, spawnChild } = this.self;
    if (!shell) throw new Error(NO_SHELL);
    if (isSomeoneElse(options)) return "EPERM";
    const cwd = this.directory(options.cwd);
    if (typeof cwd !== "object") return cwd;

    const notice = getUnsupportedNativeExecutableMessage(options.file);
    if (notice) return this.startNothing(options, events, `${notice}\n`, 127);

    const program = shell.findProgram(options.file, cwd.path, options.env.PATH);
    if (typeof program === "string") return program;
    if (!spawnChild) {
      if (options.serialization) throw new Error(NO_FORK);
      return this.startInside(shellCommandFromArgv(options.file, options.args.slice(1)), cwd.path, options, events);
    }
    if (options.isCommandLine && program.kind === "shell") {
      return this.startInside(options.args[2], cwd.path, options, events);
    }
    return this.startWorker(this.plan(program, options), cwd.path, options, events, spawnChild);
  }

  private directory(path: string | undefined): { path: string } | ProgramError | "ENOTDIR" {
    const { shell, volume } = this.self;
    const cwd = shell!.resolve(path || ".");
    const kind = volume!.kindSync(cwd);
    return kind === "directory" ? { path: cwd } : kind === null ? "ENOENT" : "ENOTDIR";
  }

  private plan(program: Program, options: ProcessOptions): Plan {
    const [argv0, ...args] = options.args.map(String);
    if (program.kind === "shell") return { command: program.file, args: [...program.args, ...args] };
    if (program.kind === "script") return { command: "node", args: [program.path, ...args] };
    const parsed = parseNodeArguments(args);
    if (!parsed.mode && parsed.code !== undefined) {
      const path = this.self.stageCode(parsed.code, parsed.prints);
      return {
        command: "node",
        args: [path, ...parsed.args],
        execArgv: parsed.execArgv,
        argv0,
        cleanup: () => this.self.unstageCode(path),
      };
    }
    if (!parsed.mode && parsed.file !== undefined) {
      return { command: "node", args: [parsed.file, ...parsed.args], execArgv: parsed.execArgv, argv0 };
    }
    // (options that make it do something else)
    return { command: "node", args };
  }

  private outlet(entry: Stdio | undefined, fd: number): Outlet {
    switch (entry?.type) {
      case "pipe":
      case "overlapped":
        return { mode: "pipe", write: entry.handle ? (text) => entry.handle!.receive(textToBytes(text)) : null };
      case "wrap":
        return { mode: "pipe", write: (text) => entry.stream.write(Buffer.from(textToBytes(text))) };
      case "inherit":
      case "fd": {
        const from = entry.fd!;
        if (from === 1 || from === 2) {
          return { mode: from === fd ? "inherit" : "pipe", write: (text) => this.self.write(from, text) };
        }
        const { files } = this.self;
        const path = files?.pathOf(from);
        return path ? { mode: "pipe", write: (text) => files!.write(from, textToBytes(text), null), path } : NOWHERE;
      }
      default:
        return NOWHERE;
    }
  }

  /** What a child reads that isn't this process's own input or a pipe: nothing, or the rest of a file. */
  private givenInput(entry: Stdio): string | undefined {
    if (entry.type === "ignore") return "";
    if (entry.type !== "fd" || entry.fd === 0) return undefined;
    try {
      return bytesToText(this.self.files!.readAll(entry.fd!));
    } catch {
      return "";
    }
  }

  /** Gives back what to do once the child has ended. */
  private static connectInput(entry: Stdio, write: (text: string) => void, end: () => void): () => void {
    const { handle, stream } = entry;
    const pass = (data: Uint8Array | string) => write(typeof data === "string" ? data : bytesToText(data));
    if (handle) handle.open(pass, end);
    if (entry.type !== "wrap") return () => {};
    stream.on("data", pass);
    stream.on("end", end);
    return () => {
      stream.off("data", pass);
      stream.off("end", end);
      // (the rest is for whoever reads it next)
      stream.pause();
    };
  }

  private startWorker(
    plan: Plan,
    cwd: string,
    options: ProcessOptions,
    events: ProcessEvents,
    spawnChild: SpawnChildCallback,
  ): RunningProcess {
    const [stdin, ...others] = options.stdio;
    const [stdout, stderr] = [this.outlet(others[0], 1), this.outlet(others[1], 2)];
    const files: Record<number, string> = {};
    if (stdout.path) files[1] = stdout.path;
    if (stderr.path) files[2] = stderr.path;
    const input = this.givenInput(stdin);
    const inherits = stdin.type === "inherit" || (stdin.type === "fd" && stdin.fd === 0);
    const pid = this.takePid();
    let disconnectInput = (): void => {};
    const operation = spawnChild(plan.command, plan.args, {
      pid,
      cwd,
      env: options.env,
      stdio: [inherits ? "inherit" : stdin.type === "ignore" ? "ignore" : "pipe", stdout.mode, stderr.mode],
      ...(input !== undefined && { input }),
      ...((stdout.path || stderr.path) && { files }),
      ...(plan.execArgv?.length && { execArgv: plan.execArgv }),
      ...(plan.argv0 !== undefined && { argv0: plan.argv0 }),
      ...(options.detached && { detached: true }),
      onStdout: (text) => stdout.write?.(text),
      onStderr: (text) => stderr.write?.(text),
      ...(options.serialization && {
        ipc: options.serialization,
        onMessage: events.message,
        onDisconnect: events.disconnect,
      }),
    });
    const ended = () => {
      this.release(pid);
      disconnectInput();
      plan.cleanup?.();
    };
    operation.then(
      (result) => {
        ended();
        events.exit(result.exitCode, result.signal ?? null);
      },
      (error) => {
        ended();
        events.error(error?.code ?? (error instanceof Error ? error : new Error(String(error))));
      },
    );
    if (input === undefined && !inherits) {
      disconnectInput = WorkerHost.connectInput(
        stdin,
        (text) => operation.writeStdin?.(text),
        () => operation.endStdin?.(),
      );
    }
    return {
      pid,
      kill: (signal) => signal === 0 || (operation.kill?.(signal) ?? false),
      send: (message) => operation.send?.(message),
      disconnect: () => operation.disconnect?.(),
    };
  }

  /** A shell of its own, in this process. */
  private startInside(line: string, cwd: string, options: ProcessOptions, events: ProcessEvents): RunningProcess {
    const { shell } = this.self;
    const [stdin, ...others] = options.stdio;
    const [stdout, stderr] = [this.outlet(others[0], 1), this.outlet(others[1], 2)];
    const given = this.givenInput(stdin);
    const inherits = stdin.type === "inherit" || (stdin.type === "fd" && stdin.fd === 0);
    const input = new InputQueue();
    let disconnectInput = (): void => {};
    if (given !== undefined) {
      input.push(given);
      input.end();
    } else if (!inherits) {
      disconnectInput = WorkerHost.connectInput(stdin, (text) => input.push(text), () => input.end());
    }

    const pid = this.takePid();
    this.self.announceShell?.(pid, line);
    const stop = new AbortController();
    const programs = new Set<RunningProgram>();
    let hasEnded = false;
    let killedBy: string | null = null;
    const ended = (): void => {
      hasEnded = true;
      this.release(pid);
      disconnectInput();
      this.self.announceShell?.(pid, null);
    };
    const end = (code: number, signal: string | null): void => {
      if (hasEnded) return;
      ended();
      events.exit(code, signal);
    };
    const abort = (signal: string): void => {
      killedBy ??= signal;
      stop.abort(new SignalReason(signal));
      // (a command that doesn't notice goes on for nobody)
      nextTick(() => end(0, signal));
    };

    nextTick(() => {
      if (stop.signal.aborted) return;
      shell!.execApart(line, {
        cwd,
        env: options.env,
        pid,
        signal: stop.signal,
        input: inherits ? undefined : input,
        programs,
        onStdout: (text) => stdout.write?.(text),
        onStderr: (text) => stderr.write?.(text),
      }).then(
        ({ exitCode }) => end(exitCode, killedBy),
        (error) => {
          if (hasEnded) return;
          ended();
          events.error(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });

    return {
      pid,
      kill: (signal) => {
        if (hasEnded) return false;
        if (signal !== 0) signalPrograms(programs, signal, abort);
        return true;
      },
    };
  }

  /** As if a program ran that only says this. */
  private startNothing(options: ProcessOptions, events: ProcessEvents, text: string, code: number): RunningProcess {
    const stderr = this.outlet(options.stdio[2], 2);
    const pid = this.takePid();
    nextTick(() => {
      this.release(pid);
      stderr.write?.(text);
      events.exit(code, null);
    });
    return { pid, kill: () => false };
  }

  // While this process waits

  runSync(options: ProcessOptions): SyncOutcome {
    const { shell, syncChannel, volume, catchUp } = this.self;
    if (!shell) throw new Error(NO_SHELL);
    const failed = (error: string): SyncOutcome => ({ pid: 0, status: null, signal: null, output: null, error });
    if (isSomeoneElse(options)) return failed("EPERM");
    const cwd = this.directory(options.cwd);
    if (typeof cwd !== "object") return failed(cwd);
    const notice = getUnsupportedNativeExecutableMessage(firstWord(options));
    if (notice) return this.deliver(options, { stdout: "", stderr: `${notice}\n`, exitCode: 127 });
    const program = shell.findProgram(options.file, cwd.path, options.env.PATH);
    if (typeof program === "string") return failed(program);

    const now = this.runNow(options, cwd.path);
    if (now) return this.deliver(options, now);
    if (!syncChannel) throw new Error(NO_WAITING);

    const plan = this.plan(program, options);
    const [stdin, ...others] = options.stdio;
    const [stdout, stderr] = [this.outlet(others[0], 1), this.outlet(others[1], 2)];
    const inherits = stdin.type === "inherit" || (stdin.type === "fd" && stdin.fd === 0);
    const input = stdin.input !== undefined ? bytesToText(stdin.input as Uint8Array) : (this.givenInput(stdin) ?? "");
    const pid = this.takePid();
    const syncSlot = syncChannel.allocateSlot();
    // (the child may read what this process is still writing)
    volume?.settleWrites();
    const message: WorkerToMain_SpawnSync = {
      type: "spawn-sync",
      requestId: nextRequestId++,
      pid,
      command: plan.command,
      args: plan.args,
      cwd: cwd.path,
      env: options.env,
      syncSlot,
      stdio: [inherits ? "inherit" : "pipe", stdout.mode, stderr.mode],
      ...(!inherits && { stdin: input ? [input] : [], stdinEnded: true }),
      ...(plan.execArgv?.length && { execArgv: plan.execArgv }),
      ...(plan.argv0 !== undefined && { argv0: plan.argv0 }),
      ...(options.timeout && { timeout: options.timeout }),
      ...(Number.isFinite(options.maxBuffer) && { maxBuffer: options.maxBuffer }),
      ...(options.killSignal && { killSignal: options.killSignal }),
      ...(catchUp && { catchesUp: true }),
    };
    (self as unknown as Worker).postMessage(message);
    try {
      // (one that is bigger than a slot comes in pieces)
      const result = syncChannel.waitForResult(syncSlot, Infinity, () =>
        (self as unknown as Worker).postMessage({ type: "sync-more", syncSlot }));
      catchUp?.();
      if (result.error && !["ENOBUFS", "ETIMEDOUT"].includes(result.error)) return failed(result.error);
      return this.deliver(options, result, pid);
    } finally {
      plan.cleanup?.();
    }
  }

  /** Puts the output of a program where its streams go. */
  private deliver(
    options: ProcessOptions,
    result: { stdout: string; stderr: string; exitCode: number; signal?: string | null; error?: string },
    pid = this.takePid(),
  ): SyncOutcome {
    this.release(pid);
    const output = options.stdio.map((entry, fd) => {
      const text = fd === 1 ? result.stdout : fd === 2 ? result.stderr : "";
      if (entry.type === "pipe" || entry.type === "overlapped") return fd === 0 ? null : textToBytes(text);
      if (text) this.outlet(entry, fd).write?.(text);
      return null;
    });
    const { exitCode, signal = null, error } = result;
    return { pid, status: signal || error ? null : exitCode, signal, output, error };
  }

  /** Commands that need no worker: what they do is done at once. */
  private runNow(options: ProcessOptions, cwd: string): ShellResult | null {
    const words = commandWords(options);
    if (!words) return null;
    const { shell, syncChannel } = this.self;
    const say = (stdout: string): ShellResult => ({ stdout: `${stdout}\n`, stderr: "", exitCode: 0 });
    const name = canonicalVirtualCommandName(words[0]);
    if (words.length === 2 && (words[1] === "--version" || words[1] === "-v")) {
      const version = { ...PROGRAM_VERSIONS }[name];
      if (version) return say(version);
    }
    // (Next.js asks for it)
    if (/^(?:npm|yarn|pnpm) config get registry$/.test(words.join(" "))) return say(NPM_REGISTRY_URL_SLASH.slice(0, -1));
    if (name === "git" && this.self.volume) {
      const answer = answerGitQuery(this.self.volume, cwd, words.slice(1));
      if (answer) return answer;
    }
    const { type, fd } = options.stdio[1];
    const isTerminal = (type === "inherit" || (type === "fd" && fd === 1)) && !!globalThis.process.stdout?.isTTY;
    const result = shell!.runNow(words, cwd, options.env, isTerminal);
    if (result || syncChannel) return result;
    // without workers to wait for, some things can still be said
    if (typeof shell!.findProgram(words[0], cwd, options.env.PATH) === "string") {
      return { stdout: "", stderr: `/bin/sh: 1: ${words[0]}: not found\n`, exitCode: 127 };
    }
    if (name === "git") {
      const text = `fatal: '${words[1] ?? ""}' is not a sync-supported git command in Nodepod\n`;
      return { stdout: "", stderr: text, exitCode: 1 };
    }
    return null;
  }
}

const PROGRAM_VERSIONS: Record<string, string> = {
  node: VERSIONS.NODE,
  npm: VERSIONS.NPM,
  pnpm: VERSIONS.PNPM,
  yarn: VERSIONS.YARN,
  bun: VERSIONS.BUN,
  git: `git version ${VERSIONS.GIT}`,
};

const isShell = (file: string): boolean => /^(?:(?:\/usr)?\/bin\/)?(?:ba)?sh$/.test(file);

/** The line that a shell gets with -c, if that is what runs. */
const commandLine = ({ file, args }: ProcessOptions): string | undefined =>
  isShell(file) && args.length === 3 && args[1] === "-c" ? args[2] : undefined;

const firstWord = (options: ProcessOptions): string =>
  (commandLine(options)?.trim().split(/\s+/, 1)[0] ?? options.file).replace(/^['"]|['"]$/g, "");

// words without anything for the shell to do but take quotes away
const PLAIN_LINE = /^(?:\s*(?:[\w@%+=:,./-]|'[^'\n]*'|"[^"$`\\!\n]*")+)+\s*$/;
const WORD = /(?:[\w@%+=:,./-]|'[^']*'|"[^"]*")+/g;

/** The words of a command that is just a command, whether a shell starts it or not. */
function commandWords(options: ProcessOptions): string[] | null {
  const line = commandLine(options);
  if (line === undefined) return isShell(options.file) ? null : [options.file, ...options.args.slice(1)];
  if (!PLAIN_LINE.test(line)) return null;
  const words = line.match(WORD)!;
  if (/^\w+=/.test(words[0])) return null;
  return words.map((word) => word.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
}

/** Where `node` is. */
export const NODE_PATH = MOCK_PROCESS.EXEC_PATH;
