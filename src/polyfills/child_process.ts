// child_process polyfill -- exec, execSync, spawn, fork backed by NodepodShell.
// Integrates with MemoryVolume directly.

import { NodepodShell } from "../shell/shell-interpreter.js";
import type { RunningProgram, ShellResult, ShellContext } from "../shell/shell-types.js";
import childProcess, {
  ChildProcess,
  exec,
  execFile,
  execFileSync,
  execSync,
  fork,
  promises,
  spawn,
  spawnSync,
} from "./child-process-api.js";
import { findChild, setProcessHost } from "../helpers/child-process.js";
import { InputQueue } from "../helpers/input-queue.js";
import { setupParentChannel, type IpcReceiver, type IpcSerialization, type IpcTransport } from "../helpers/ipc-channel.js";
import {
  getUnsupportedNativeExecutableMessage,
  WorkerHost,
  type SpawnChildCallback,
  type SpawnChildOperation,
} from "../helpers/process-host.js";
import { textToBytes } from "../helpers/byte-text.js";
import { endsProcess, signalExitCode, signalNumber, signalPrograms, SignalReason } from "../helpers/signals.js";
import { parseAst } from "./rollup.js";
import type { ProcessPlace, ProgramInfo, TerminalStreams } from "../threading/worker-protocol.js";
import type { MemoryVolume } from "../memory-volume.js";
import { ScriptEngine } from "../script-engine.js";
import { getWorkerTransformCache } from "../threading/worker-transform-cache.js";
import { prewarmEsbuild } from "../helpers/esbuild-engine.js";
import type { PackageManifest } from "../types/manifest.js";
import type { ReadStream } from "./tty.js";
import {
  getRegistry,
  isExitSentinel,
  ProcessExitSentinel,
  type Handle,
} from "../helpers/event-loop.js";
import { createProcessContext, getActiveContext, setActiveContext } from "../threading/process-context.js";
import type { ProcessContext } from "../threading/process-context.js";
import type { PmDeps, PkgManager } from "../shell/commands/pm-types.js";
import type { ShellOptions } from "../shell/shell-options.js";
import { shellCommandFromArgv, shellQuote } from "../shell/shell-helpers.js";
import { createNpmCommand } from "../shell/commands/npm.js";
import { createPnpmCommand } from "../shell/commands/pnpm.js";
import { createYarnCommand } from "../shell/commands/yarn.js";
import { createBunCommand, createBunxCommand } from "../shell/commands/bun.js";
import { createNodeCommand, createNpxCommand } from "../shell/commands/node.js";
import { createGitCommand } from "../shell/commands/git.js";
import { createPsCommand } from "../shell/commands/ps.js";
import { format as utilFormat, inspect, stripVTControlCharacters } from "./util.js";
import { DEFAULT_ENV, MOCK_PROCESS, VERSIONS } from "../constants/config.js";
import { closeAllServers, getAllServers } from "./http.js";
import { disposeAllTimers } from "./timers.js";
import { setProcessKillRouter } from "./process.js";
import type { SyncChannelWorker } from "../threading/sync-channel.js";
import {
  hasGlobalFlag,
  withoutGlobalFlags,
  globalContext,
  linkGlobalBins,
  unlinkGlobalBins,
  npmConfig as pmNpmConfig,
  npmPkg as pmNpmPkg,
  npmPack as pmNpmPack,
  npmPing,
  npmWhoami,
  npmFund,
  npmOutdated,
  npmAudit,
  clearPmCaches,
  readPackageLock,
  packageJsonDepsMatchLock,
  resolveRegistry,
} from "../packages/pm-cli.js";

let _shell: NodepodShell | null = null;
let _vol: MemoryVolume | null = null;

// grab the native setTimeout before script-engine patches it. we use this
// to yield to the host task queue without creating a tracked Handle that
// would bump the refed count.
const _nativeSetTimeout: typeof globalThis.setTimeout =
  globalThis.setTimeout.bind(globalThis);

let _syncChannel: SyncChannelWorker | null = null;
let _sabEnabled = true;

let _stdoutSink: ((text: string) => void) | null = null;
let _stderrSink: ((text: string) => void) | null = null;
let _haltSignal: AbortSignal | null = null;

// which streams of this process are a terminal: those of a child are if it has its parent's
const ALL_TERMINAL: TerminalStreams = { stdin: true, stdout: true, stderr: true };
let _isTTY = ALL_TERMINAL;

let _termCols: (() => number) | null = null;
let _termRows: (() => number) | null = null;

let _rawModeChangeCb: ((isRaw: boolean) => void) | null = null;

// every executeNodeBinary adds its proc here so terminal resizes can be
// pushed to the currently-running script. cleared on exit.
const _activeProcs = new Set<{
  stdout: { _setSize?: (c: number, r: number) => boolean };
  stderr: { _setSize?: (c: number, r: number) => boolean };
}>();

// called by the worker when it gets a "resize" from the main thread.
// matches Node: only stdout and stderr fire 'resize', stdin is a ReadStream
// and doesn't have the event at all.
export function notifyTerminalResize(cols: number, rows: number): void {
  for (const p of _activeProcs) {
    p.stdout?._setSize?.(cols, rows);
    p.stderr?._setSize?.(cols, rows);
  }
}

// context-aware state accessors: check ProcessContext first, fall back to module globals

function getStdoutSink(): ((text: string) => void) | null {
  const ctx = getActiveContext();
  return ctx?.stdoutSink ?? _stdoutSink;
}

function getStderrSink(): ((text: string) => void) | null {
  const ctx = getActiveContext();
  return ctx?.stderrSink ?? _stderrSink;
}

function getHaltSignal(): AbortSignal | null {
  const ctx = getActiveContext();
  return ctx ? ctx.abortController.signal : _haltSignal;
}

function getLiveStdin(): ReadStream | null {
  const ctx = getActiveContext();
  return ctx?.liveStdin ?? _liveStdin;
}

function getTermCols(): number {
  const ctx = getActiveContext();
  return ctx?.termCols?.() ?? _termCols?.() ?? 80;
}

function getTermRows(): number {
  const ctx = getActiveContext();
  return ctx?.termRows?.() ?? _termRows?.() ?? 24;
}

/** What node prints for an error that nobody caught. */
function formatUncaught(e: unknown): string {
  return `${typeof e === "string" ? e : inspect(e)}\n`;
}

function ignoreExitRejection(event: PromiseRejectionEvent): void {
  if (isExitSentinel(event.reason)) event.preventDefault();
}

/** And for a promise that is rejected with something else than an error. */
function formatUnhandledRejection(reason: unknown): string {
  if (reason instanceof Error) return formatUncaught(reason);
  const text =
    reason !== null && typeof reason === "object" ? `#<${reason.constructor?.name || "Object"}>` : String(reason);
  return (
    "UnhandledPromiseRejection: This error originated either by throwing inside of an async function without a " +
    "catch block, or by rejecting a promise which was not handled with .catch(). " +
    `The promise rejected with the reason "${text}". {\n  code: 'ERR_UNHANDLED_REJECTION'\n}\n`
  );
}

export function setStreamingCallbacks(cfg: {
  onStdout?: (t: string) => void;
  onStderr?: (t: string) => void;
  signal?: AbortSignal;
  getCols?: () => number;
  getRows?: () => number;
  onRawModeChange?: (isRaw: boolean) => void;
  // all of them, unless it says otherwise
  isTTY?: TerminalStreams;
}): void {
  _isTTY = cfg.isTTY ?? ALL_TERMINAL;
  _stdoutSink = cfg.onStdout ?? null;
  _stderrSink = cfg.onStderr ?? null;
  _haltSignal = cfg.signal ?? null;
  _termCols = cfg.getCols ?? null;
  _termRows = cfg.getRows ?? null;
  _rawModeChangeCb = cfg.onRawModeChange ?? null;
  _shell?.setCancellationSignal(cfg.signal ?? null);
  _shell?.setOutput(cfg.onStdout ?? null, cfg.onStderr ?? null, _isTTY.stdout);

  // also update active ProcessContext if present
  const ctx = getActiveContext();
  if (ctx) {
    ctx.stdoutSink = cfg.onStdout ?? null;
    ctx.stderrSink = cfg.onStderr ?? null;
    if (cfg.signal) {
      cfg.signal.addEventListener("abort", () => ctx.abortController.abort(), { once: true });
    }
    ctx.termCols = cfg.getCols ?? null;
    ctx.termRows = cfg.getRows ?? null;
  }
}

export function clearStreamingCallbacks(): void {
  _isTTY = ALL_TERMINAL;
  _stdoutSink = null;
  _stderrSink = null;
  _haltSignal = null;
  _termCols = null;
  _termRows = null;
  _rawModeChangeCb = null;
  _shell?.setCancellationSignal(null);
  _shell?.setOutput(null, null);

  // also clear active ProcessContext if present
  const ctx = getActiveContext();
  if (ctx) {
    ctx.stdoutSink = null;
    ctx.stderrSink = null;
    ctx.termCols = null;
    ctx.termRows = null;
  }
}

// set the SyncChannelWorker for true blocking execSync/spawnSync in worker mode
export function setSyncChannel(channel: SyncChannelWorker): void {
  _syncChannel = channel;
}

export function setSabEnabled(enabled: boolean): void {
  _sabEnabled = enabled;
}

let _spawnChildFn: SpawnChildCallback | null = null;

export function setSpawnChildCallback(fn: SpawnChildCallback | null): void {
  _spawnChildFn = fn;
}
export type { SpawnChildCallback, SpawnChildOperation } from "../helpers/process-host.js";

/** What only whoever runs all processes can do. */
export interface ProcessControl {
  /** Gives a process, or with a negative number a group of them, a signal. Null if there is none. */
  kill(pid: number, signal: string | 0): boolean | null;
  list(): ProgramInfo[];
  /** Tells that a shell runs inside this process, or no longer does. */
  announceShell(pid: number, command: string | null): void;
  /** Tells for which signals the program has listeners. Others end it. */
  listensTo(signals: string[]): void;
  /** Gets the files that others changed while this process waited. Null if it always has to send for all of them. */
  readonly catchUp: (() => void) | null;
}

let _processControl: ProcessControl | null = null;

export function setProcessControl(control: ProcessControl | null): void {
  _processControl = control;
}

/** What runs in this process now. */
export const runningPrograms = (): Set<RunningProgram> => _shell!.runningPrograms;

/** A signal from another program, for what runs here. `end` is called if that ends by it. */
export function receiveSignal(signal: string, end: (signal: string) => void): void {
  signalPrograms(runningPrograms(), signal, end);
}

/** A signal from whoever runs all processes: whether a program here listens to it, and so needs some time. */
export function tellPrograms(signal: string): boolean {
  const listening = [...runningPrograms()].filter((program) => program.listensTo?.(signal));
  for (const program of listening) program.kill(signal);
  return listening.length > 0;
}

/** A signal for a shell that runs inside this process. */
export function signalShell(pid: number, signal: string): void {
  (findChild(pid) as any)?._handle?.kill(signal);
}

const host = new WorkerHost({
  get shell() {
    return _shell;
  },
  get volume() {
    return _vol;
  },
  get spawnChild() {
    return _spawnChildFn;
  },
  get syncChannel() {
    return _syncChannel;
  },
  get catchUp() {
    return _processControl?.catchUp ?? null;
  },
  get files() {
    return getActiveContext()?.files ?? null;
  },
  get announceShell() {
    return _processControl ? _processControl.announceShell : null;
  },
  write(fd, text) {
    (fd === 1 ? getStdoutSink() : getStderrSink())?.(text);
  },
  stageCode,
  unstageCode,
});

// The channel to the process that forked this one. Messages can come before
// the program runs.
interface ParentChannel {
  transport: Pick<IpcTransport, "send" | "close">;
  serialization: IpcSerialization;
}
let _parentChannel: ParentChannel | null = null;
let _parentReceiver: IpcReceiver | null = null;
let _parentEvents: Array<(receiver: IpcReceiver) => void> = [];

export function setParentChannel(channel: ParentChannel | null): void {
  _parentChannel = channel;
}

function tellParentReceiver(event: (receiver: IpcReceiver) => void): void {
  if (_parentReceiver) event(_parentReceiver);
  else _parentEvents.push(event);
}

export function setParentReceiver(receiver: IpcReceiver | null): void {
  _parentReceiver = receiver;
  if (receiver) for (const event of _parentEvents.splice(0)) event(receiver);
}

export const receiveFromParent = (message: unknown): void => tellParentReceiver((receiver) => receiver.receive(message));
export const endParentChannel = (): void => tellParentReceiver((receiver) => receiver.end());

export function getShellCwd(): string {
  return _shell?.getCwd() ?? "/";
}

// called by process.chdir() so subsequent exec/spawn without explicit cwd pick up the new dir
export function setShellCwd(dir: string): void {
  if (_shell) _shell.setCwd(dir);
}

// runs command inline in the current worker via NodepodShell (NOT a child process).
// child_process.exec() spawns a new worker; shellExec() runs in THIS process.
export function shellExec(
  cmd: string,
  opts: { cwd?: string; env?: Record<string, string> },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
): void {
  if (!_shell) {
    callback(new Error("[Nodepod] Shell not initialized"), "", "");
    return;
  }
  _shell.exec(cmd, opts).then(
    (result) => {
      if (result.exitCode !== 0) {
        const e = new Error(`Command failed: ${cmd}`);
        (e as any).code = result.exitCode;
        callback(e, result.stdout, result.stderr);
      } else {
        callback(null, result.stdout, result.stderr);
      }
    },
    (e) => {
      callback(e instanceof Error ? e : new Error(String(e)), "", "");
    },
  );
}

let _liveStdin: ReadStream | null = null;

// check if the live process stdin is in raw mode (library handles its own echo)
export function isStdinRaw(): boolean {
  return !!getLiveStdin()?.isRaw;
}

// Input that arrives while no script is reading (a shell still starting the
// program, as `sh -c "node app.js"` does), kept for the next script's stdin as
// a terminal keeps typed-ahead input for its next reader. Like a terminal's
// typeahead buffer it is bounded: past STDIN_BACKLOG_LIMIT characters the
// oldest input is dropped, so a long-running program that never reads stdin
// doesn't hand the next reader everything typed meanwhile.
export const STDIN_BACKLOG_LIMIT = 4096;
let _stdinQueue = new InputQueue(STDIN_BACKLOG_LIMIT);

/** The stdin of this process is a pipe: all that comes through it is for whoever reads it. */
function useStdinPipe(): void {
  const { data, ended } = takeStdinBacklog();
  _stdinQueue = new InputQueue();
  for (const text of data) _stdinQueue.push(text);
  if (ended) _stdinQueue.end();
  _stdinIsPipe = true;
  _shell?.setInput(_stdinQueue);
}
let _stdinIsPipe = false;

function _handOverStdinBacklog(stdin: ReadStream): void {
  const { data, ended } = takeStdinBacklog();
  for (const text of data) stdin._feedData(textToBytes(text));
  if (ended) stdin._feedEnd();
}

/** Whether a script in this worker is reading stdin now. */
export function hasLiveStdin(): boolean {
  return getLiveStdin() !== null;
}

/** Takes the input kept for the next reader, for a child that inherits stdin. */
export function takeStdinBacklog(): { data: string[]; ended: boolean } {
  const kept = { data: _stdinQueue.take(), ended: _stdinQueue.ended };
  // (after the end of a terminal's input comes more)
  if (kept.ended && !_stdinIsPipe) _stdinQueue = new InputQueue(STDIN_BACKLOG_LIMIT);
  return kept;
}

export function sendStdin(text: string): void {
  const stdin = getLiveStdin();
  if (stdin) stdin._feedData(textToBytes(text));
  else _stdinQueue.push(text);
}

export function endStdin(): void {
  const stdin = getLiveStdin();
  if (stdin) stdin._feedEnd();
  // (the next reader sees that too, if it is a pipe)
  if (!stdin || _stdinIsPipe) _stdinQueue.end();
}

let _place: Partial<ProcessPlace> = {};

export function initShellExec(
  volume: MemoryVolume,
  opts?: { cwd?: string; env?: Record<string, string>; shell?: ShellOptions; place?: ProcessPlace },
): void {
  _vol = volume;
  _place = opts?.place ?? {};
  const { pid, parentPid, firstChildPid, hasWholeEnv } = _place;
  if (firstChildPid !== undefined) host.setPids(firstChildPid);
  if (_place.stdinIsPipe) useStdinPipe();

  _shell = new NodepodShell(volume, {
    cwd: opts?.cwd ?? "/",
    env: hasWholeEnv ? opts?.env : {
      HOME: "/home/user",
      USER: "user",
      PATH: "/usr/local/bin:/usr/bin:/bin:/node_modules/.bin",
      NODE_ENV: "development",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      npm_config_user_agent: DEFAULT_ENV.npm_config_user_agent,
      npm_execpath: DEFAULT_ENV.npm_execpath,
      npm_node_execpath: DEFAULT_ENV.npm_node_execpath,
      ...opts?.env,
    },
    shell: opts?.shell,
    pid,
    parentPid,
  });
  if (_stdinIsPipe) _shell.setInput(_stdinQueue);
  _shell.setKill(killProcess);

  const pmDeps: PmDeps = {
    installPackages,
    uninstallPackages,
    listPackages,
    runScript,
    npmInitOrCreate,
    npmInfo,
    npmPack: (ctx) => pmNpmPack(_vol!, ctx),
    npmConfig: (args, ctx) => pmNpmConfig(_vol!, args, ctx),
    npmPkg: (args, ctx) => pmNpmPkg(_vol!, args, ctx),
    npmCi,
    npmOutdated: (ctx) => npmOutdated(_vol!, ctx),
    npmAudit: (ctx) => npmAudit(_vol!, ctx),
    npmFund: (ctx) => npmFund(_vol!, ctx),
    npmPing: (ctx) => npmPing(_vol!, ctx),
    npmWhoami: (ctx) => npmWhoami(_vol!, ctx),
    npmCacheClean: () => clearPmCaches(),
    npxExecute,
    executeNodeBinary: executeShellNodeBinary,
    runCode: async (code, args, ctx, { prints, ...opts }) => {
      const path = stageCode(code, prints);
      try {
        return await executeShellNodeBinary(path, args, ctx, opts);
      } finally {
        unstageCode(path);
      }
    },
    removeNodeModules: (cwd) => {
      const dir = `${cwd}/node_modules`.replace(/\/+/g, "/");
      if (_vol!.existsSync(dir)) removeDir(_vol!, dir);
    },
    formatErr,
    formatWarn,
    hasFile: (p) => !!_vol && _vol.existsSync(p),
    readFile: (p) => _vol!.readFileSync(p, "utf8") as string,
    writeFile: (p, data) => _vol!.writeFileSync(p, data),
  };

  _shell.registerCommand(createNodeCommand(pmDeps));
  _shell.registerCommand(createNpxCommand(pmDeps));
  _shell.registerCommand(createNpmCommand(pmDeps));
  _shell.registerCommand(createPnpmCommand(pmDeps));
  _shell.registerCommand(createYarnCommand(pmDeps));
  _shell.registerCommand(createBunCommand(pmDeps));
  _shell.registerCommand(createBunxCommand(pmDeps));
  _shell.registerCommand(createGitCommand());
  _shell.registerCommand(createPsCommand(() => _processControl?.list() ?? []));
}

// node -e / -p helpers (used by PmDeps)

async function executeShellNodeBinary(
  filePath: string,
  args: string[],
  ctx: ShellContext,
  opts?: { execArgv?: string[] },
): Promise<ShellResult> {
  if (!_spawnChildFn) return executeNodeBinary(filePath, args, ctx, { ...opts, input: ctx.stdin });
  // package scripts run Node binaries in a dedicated worker. stream output and
  // inherit stdin so long-running interactive CLIs behave like local processes.
  // Output going to a pipe, a file or a substitution (ctx.stdoutCaptured,
  // ctx.stderrCaptured) isn't streamed: it reaches the shell in the result
  // only, so `node app.js > out.txt` and `node app.js | grep x` don't also
  // print it. Input from a pipe or a redirect is the child's whole stdin.
  const piped = ctx.stdin !== undefined;
  // (the input of this process gets to those that inherit it)
  const input = piped || ctx.input === _stdinQueue ? undefined : ctx.input;
  const stdio: Array<"pipe" | "inherit"> = [
    piped || input ? "pipe" : "inherit",
    ctx.stdoutCaptured ? "pipe" : "inherit",
    ctx.stderrCaptured ? "pipe" : "inherit",
  ];
  const pid = host.takePid();
  const operation = _spawnChildFn("node", [filePath, ...args], {
    pid,
    ...(ctx.shellPid !== undefined ? { parentPid: ctx.shellPid } : {}),
    cwd: ctx.cwd,
    env: ctx.env,
    // a background job writes to the terminal but doesn't read from it
    stdio: ctx.background
      ? ["pipe", ctx.stdoutCaptured ? "pipe" : "inherit", ctx.stderrCaptured ? "pipe" : "inherit"]
      : stdio.every((mode) => mode === "inherit") ? "inherit" : stdio,
    ...(piped ? { input: ctx.stdin } : {}),
    // apart from args: the child runs the file directly, without parsing node's options again
    ...(opts?.execArgv?.length ? { execArgv: opts.execArgv } : {}),
    ...(ctx.background ? { background: true } : {}),
    onStdout: ctx.writeStdout,
    onStderr: ctx.writeStderr,
  });
  const program: RunningProgram = { kill: (signal) => operation.kill?.(signal) ?? false, ended: operation };
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    const { reason } = ctx.signal!;
    // (a signal for all of them reached it already: it may do something with that)
    if (reason instanceof SignalReason && reason.isForced) {
      killTimer = _nativeSetTimeout(() => operation.kill?.("SIGKILL"), SIGNAL_GRACE_MS);
    } else {
      operation.kill?.("SIGKILL");
    }
  };
  if (ctx.signal?.aborted) onAbort();
  else ctx.signal?.addEventListener("abort", onAbort, { once: true });
  ctx.programs?.add(program);
  const stopInput = new AbortController();
  if (input) void passInput(input, operation, stopInput.signal);
  try {
    const result = await operation;
    const exitCode = ctx.signal?.aborted ? abortedExitCode(ctx.signal) : result.exitCode;
    // (without what it wrote already)
    return { stdout: result.stdout, stderr: result.stderr, exitCode };
  } catch (error) {
    return {
      stdout: "",
      stderr: `node: ${error instanceof Error ? error.message : String(error)}\n`,
      exitCode: ctx.signal?.aborted ? abortedExitCode(ctx.signal) : 1,
    };
  } finally {
    clearTimeout(killTimer);
    stopInput.abort();
    ctx.programs?.delete(program);
    host.release(pid);
    ctx.signal?.removeEventListener("abort", onAbort);
  }
}

/** How long a program that got a signal from outside has to end itself. */
export const SIGNAL_GRACE_MS = 200;

/** Ctrl-C and whoever runs the processes give 130, as it always was. */
const abortedExitCode = ({ reason }: AbortSignal): number =>
  reason instanceof SignalReason && !reason.isForced ? signalExitCode(reason.signal) : 130;

async function passInput(input: InputQueue, operation: SpawnChildOperation, signal: AbortSignal): Promise<void> {
  for (let text; (text = await input.read(signal)) !== null; ) operation.writeStdin?.(text);
  if (!signal.aborted) operation.endStdin?.();
}

// `node -e` sources are staged as a root-level file so the child worker that
// runs them can see it through the VFS sync. The name marks it as an [eval]
// module: executeNodeBinary resolves its relative imports from the cwd rather
// than from `/`, matching node.
const EVAL_SCRIPT_PREFIX = "/<eval-";

function isEvalScriptPath(path: string): boolean {
  return path.startsWith(EVAL_SCRIPT_PREFIX) && path.lastIndexOf("/") === 0;
}

function stageCode(code: string, prints: boolean): string {
  const path = `${EVAL_SCRIPT_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}>.js`;
  _vol!.writeFileSync(path, prints ? printing(code) : code);
  return path;
}

function unstageCode(path: string): void {
  try {
    if (_vol!.existsSync(path)) _vol!.unlinkSync(path);
  } catch {
    /* ignore */
  }
}

/** Code that prints what `code` gives. */
function printing(code: string): string {
  const expression = `(${code}\n)`;
  try {
    parseAst(expression);
    return `console.log(${expression});\n`;
  } catch {
    // (statements: the last one counts)
    return `console.log(eval(${JSON.stringify(code)}));\n`;
  }
}

// npm helpers

function removeDir(vol: MemoryVolume, dir: string, state = { entries: 0 }): void {
  const pending: Array<{ path: string; visited: boolean }> = [{ path: dir, visited: false }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.visited) {
      vol.rmdirSync(current.path);
      continue;
    }
    if (++state.entries > 100_000) throw new Error("filesystem entry limit 100000 exceeded");
    pending.push({ path: current.path, visited: true });
    for (const name of vol.readdirSync(current.path)) {
      const full = `${current.path}/${name}`;
      const st = vol.lstatSync(full);
      if (st.isDirectory()) pending.push({ path: full, visited: false });
      else {
        if (++state.entries > 100_000) throw new Error("filesystem entry limit 100000 exceeded");
        vol.unlinkSync(full);
      }
    }
  }
}

function loadManifest(
  cwd: string,
): { pkg: PackageManifest } | { fail: ShellResult } {
  const p = `${cwd}/package.json`.replace(/\/+/g, "/");
  if (!_vol!.existsSync(p))
    return {
      fail: {
        stdout: "",
        stderr: formatErr("package.json not found", "npm"),
        exitCode: 1,
      },
    };
  try {
    return {
      pkg: JSON.parse(_vol!.readFileSync(p, "utf8")) as PackageManifest,
    };
  } catch {
    return {
      fail: {
        stdout: "",
        stderr: formatErr("Malformed package.json", "npm"),
        exitCode: 1,
      },
    };
  }
}

// npm/pnpm/yarn/bun accept -s/--silent on run-script to drop the
// "> name@version script" banners (npm: loglevel silent).
function isSilentFlag(arg: string): boolean {
  return arg === "-s" || arg === "--silent";
}

async function runScript(
  args: string[],
  ctx: ShellContext,
): Promise<ShellResult> {
  // extra arguments after "--" separator (npm run dev -- --webpack) belong
  // to the script and are never interpreted here.
  const dashIdx = args.indexOf("--");
  const ownArgs = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
  const extraArgs = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];
  const silent = ownArgs.some(isSilentFlag);
  const name = ownArgs.find((a) => !isSilentFlag(a));
  if (!name) {
    const r = loadManifest(ctx.cwd);
    if ("fail" in r) return r.fail;
    const scripts = r.pkg.scripts ?? {};
    const keys = Object.keys(scripts);
    if (keys.length === 0) return { stdout: "", stderr: "", exitCode: 0 };
    let text = `Scripts in ${r.pkg.name ?? ""}:\n`;
    for (const k of keys) text += `  ${k}\n    ${scripts[k]}\n`;
    return { stdout: text, stderr: "", exitCode: 0 };
  }

  const r = loadManifest(ctx.cwd);
  if ("fail" in r) return r.fail;
  const scripts = r.pkg.scripts ?? {};
  let cmd = scripts[name];
  if (!cmd) {
    let msg = formatErr(`Missing script: "${name}"`, "npm");
    const avail = Object.keys(scripts);
    if (avail.length) {
      msg += "\nAvailable:\n";
      for (const s of avail)
        msg += `  ${A_CYAN}${s}${A_RESET}: ${A_DIM}${scripts[s]}${A_RESET}\n`;
    }
    return { stdout: "", stderr: msg, exitCode: 1 };
  }

  // append extra args after "--" to the script command (real npm behavior).
  // shell-quote so metacharacters in user args cannot alter the script pipeline.
  if (extraArgs.length > 0) {
    cmd += " " + extraArgs.map(shellQuote).join(" ");
  }

  // prepend cwd's node_modules/.bin to PATH (matches real npm behavior)
  const binDir = `${ctx.cwd}/node_modules/.bin`.replace(/\/+/g, "/");
  const existingPath = ctx.env.PATH || "";
  const pathWithBin = existingPath.includes(binDir)
    ? existingPath
    : `${binDir}:${existingPath}`;

  const env: Record<string, string> = {
    ...ctx.env,
    PATH: pathWithBin,
    npm_lifecycle_event: name,
  };
  if (r.pkg.name) env.npm_package_name = r.pkg.name;
  if (r.pkg.version) env.npm_package_version = r.pkg.version;

  let allOut = "";
  let allErr = "";
  const label = `${r.pkg.name ?? ""}@${r.pkg.version ?? ""}`;
  // banners go to stdout like real npm (output.standard), so a caller
  // capturing `npm run x` sees the same lines it would from node.
  const banner = (hdr: string) => {
    if (silent) return;
    allOut += hdr;
    ctx.writeStdout?.(hdr);
  };

  const pre = scripts[`pre${name}`];
  if (pre) {
    banner(`\n> ${label} pre${name}\n> ${pre}\n\n`);
    const pr = await ctx.exec(pre, { cwd: ctx.cwd, env });
    allOut += pr.stdout;
    allErr += pr.stderr;
    if (pr.exitCode !== 0)
      return { stdout: allOut, stderr: allErr, exitCode: pr.exitCode };
  }

  banner(`\n> ${label} ${name}\n> ${cmd}\n\n`);
  const mr = await ctx.exec(cmd, { cwd: ctx.cwd, env });
  allOut += mr.stdout;
  allErr += mr.stderr;
  if (mr.exitCode !== 0)
    return { stdout: allOut, stderr: allErr, exitCode: mr.exitCode };

  const post = scripts[`post${name}`];
  if (post) {
    banner(`\n> ${label} post${name}\n> ${post}\n\n`);
    const po = await ctx.exec(post, { cwd: ctx.cwd, env });
    allOut += po.stdout;
    allErr += po.stderr;
    if (po.exitCode !== 0)
      return { stdout: allOut, stderr: allErr, exitCode: po.exitCode };
  }

  return { stdout: allOut, stderr: allErr, exitCode: 0 };
}

// ANSI + spinner helpers for npm install output

const A_RESET = "\x1b[0m";
const A_BOLD = "\x1b[1m";
const A_DIM = "\x1b[2m";
const A_RED = "\x1b[31m";
const A_GREEN = "\x1b[32m";
const A_YELLOW = "\x1b[33m";
const A_BLUE = "\x1b[34m";
const A_MAGENTA = "\x1b[35m";
const A_CYAN = "\x1b[36m";
const A_WHITE = "\x1b[37m";
const ERASE_LINE = "\x1b[2K";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function createSpinner(text: string, ctx: ShellContext) {
  const writeFn = ctx.writeStdout ?? (() => {});
  // output read through a pipe: like npm there, just the outcome as plain text
  if (ctx.stdoutCaptured) {
    return {
      update(_t: string) {},
      succeed(t: string) {
        writeFn(stripVTControlCharacters(t) + "\n");
      },
      fail(t: string) {
        writeFn(stripVTControlCharacters(t) + "\n");
      },
      stop() {},
    };
  }
  let frame = 0;
  let current = text;
  const id = setInterval(() => {
    writeFn(
      `${ERASE_LINE}\r${A_CYAN}${SPINNER_FRAMES[frame]}${A_RESET} ${current}`,
    );
    frame = (frame + 1) % SPINNER_FRAMES.length;
  }, 80);

  return {
    update(t: string) {
      current = t;
    },
    succeed(t: string) {
      clearInterval(id);
      writeFn(`${ERASE_LINE}\r${A_GREEN}✔${A_RESET} ${t}\n`);
    },
    fail(t: string) {
      clearInterval(id);
      writeFn(`${ERASE_LINE}\r${A_RED}✖${A_RESET} ${t}\n`);
    },
    stop() {
      clearInterval(id);
    },
  };
}

// per-PM accent colors
const PM_COLORS: Record<PkgManager, string> = {
  npm: A_RED,
  pnpm: A_YELLOW,
  yarn: A_BLUE,
  bun: A_WHITE,
};

function formatProgress(msg: string, pm: PkgManager = "npm"): string {
  const accent = PM_COLORS[pm];

  const resolving = msg.match(/^Resolving\s+(.+?)\.{3}$/);
  if (resolving)
    return `${A_DIM}Resolving${A_RESET} ${accent}${resolving[1]}${A_RESET}${A_DIM}...${A_RESET}`;

  const downloading = msg.match(/^Downloading\s+(\d+)\s+package/);
  if (downloading)
    return `${A_DIM}Downloading${A_RESET} ${A_YELLOW}${downloading[1]}${A_RESET} ${A_DIM}packages...${A_RESET}`;

  const fetching = msg.match(/^(?:\s*)?Fetching\s+(.+?)\.{3}$/);
  if (fetching)
    return `${A_DIM}Fetching${A_RESET} ${accent}${fetching[1]}${A_RESET}${A_DIM}...${A_RESET}`;

  const transformed = msg.match(/^(?:\s*)?Transformed\s+(\d+)\s+file/);
  if (transformed) return `${A_DIM}${msg.trim()}${A_RESET}`;

  const installed = msg.match(/^Installed\s+(\d+)/);
  if (installed) return `${A_GREEN}${msg}${A_RESET}`;

  const skipping = msg.match(/^Skipping\s+(.+?)\s+\(up to date\)$/);
  if (skipping)
    return `${A_DIM}Skipping${A_RESET} ${accent}${skipping[1]}${A_RESET} ${A_DIM}(up to date)${A_RESET}`;

  return msg;
}

function formatInstallSummary(
  totalAdded: number,
  elapsed: string,
  pm: PkgManager,
): string {
  const pkgs = `${totalAdded} package${totalAdded !== 1 ? "s" : ""}`;
  switch (pm) {
    case "npm":
      return `${A_BOLD}added ${pkgs}${A_RESET} ${A_DIM}in ${elapsed}s${A_RESET}`;
    case "pnpm":
      return `${A_BOLD}packages:${A_RESET} ${A_GREEN}+${totalAdded}${A_RESET}\n${A_DIM}Done in ${elapsed}s${A_RESET}`;
    case "yarn":
      return `${A_BOLD}${pkgs} added${A_RESET} ${A_DIM}in ${elapsed}s${A_RESET}`;
    case "bun":
      return `${A_BOLD}${pkgs} installed${A_RESET} ${A_DIM}[${elapsed}s]${A_RESET}`;
  }
}

function formatErr(msg: string, pm: PkgManager): string {
  switch (pm) {
    case "npm":
      return `${A_RED}npm ERR!${A_RESET} ${msg}\n`;
    case "pnpm":
      return `${A_RED} ERR_PNPM${A_RESET}  ${msg}\n`;
    case "yarn":
      return `${A_RED}error${A_RESET} ${msg}\n`;
    case "bun":
      return `${A_RED}error:${A_RESET} ${msg}\n`;
  }
}

function formatWarn(msg: string, pm: PkgManager): string {
  switch (pm) {
    case "npm":
      return `${A_YELLOW}npm WARN${A_RESET} ${msg}\n`;
    case "pnpm":
      return `${A_YELLOW} WARN${A_RESET}  ${msg}\n`;
    case "yarn":
      return `${A_YELLOW}warning${A_RESET} ${msg}\n`;
    case "bun":
      return `${A_YELLOW}warn:${A_RESET} ${msg}\n`;
  }
}

// shell installs get the same IDB snapshot cache the SDK uses (plan 015).
// opened once per realm; IDB is available in workers, where the shell runs.
let _shellSnapshotCache:
  | import("../persistence/idb-cache.js").IDBSnapshotCache
  | null
  | undefined;

// set in process workers whose main thread saves install packs itself
function packSaveHandoff(): ((key: string) => boolean) | null {
  return (globalThis as { __nodepodDeferPackSave?: (key: string) => boolean }).__nodepodDeferPackSave ?? null;
}

async function getShellSnapshotCache() {
  if (_shellSnapshotCache === undefined) {
    try {
      const { openSnapshotCache } = await import("../persistence/idb-cache.js");
      _shellSnapshotCache = await openSnapshotCache();
    } catch {
      _shellSnapshotCache = null;
    }
  }
  return _shellSnapshotCache;
}

/** Flags whose following argv token is a value, not a package name. */
const INSTALL_VALUE_FLAGS = new Set([
  "--registry",
  "--prefix",
  "--cwd",
  "--cache",
  "--userconfig",
  "--globalconfig",
  "--tag",
  "--workspace",
  "-C",
]);

/** Package names from install argv, skipping flags and flag-values. */
export function installPackageNames(args: string[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      names.push(...args.slice(i + 1).filter((x) => !x.startsWith("-")));
      break;
    }
    if (a.startsWith("-")) {
      if (a.includes("=")) continue;
      if (INSTALL_VALUE_FLAGS.has(a) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    names.push(a);
  }
  return names;
}

async function installPackages(
  args: string[],
  ctx: ShellContext,
  pm: PkgManager = "npm",
  opts?: { persist?: boolean },
): Promise<ShellResult> {
  if (hasGlobalFlag(args)) return installGlobal(withoutGlobalFlags(args), ctx, pm, opts);

  const { DependencyInstaller } = await import("../packages/installer.js");
  const snapshotCache = await getShellSnapshotCache();
  const installer = new DependencyInstaller(_vol!, { cwd: ctx.cwd, snapshotCache, deferPackSave: packSaveHandoff() });
  let out = "";
  const isShown = ctx.writeStdout !== undefined;
  const startTime = Date.now();

  const spinnerText =
    pm === "bun"
      ? `${A_DIM}bun install${A_RESET} ${A_DIM}${VERSIONS.BUN_V}${A_RESET}`
      : `${A_DIM}Resolving dependencies...${A_RESET}`;
  const spinner = createSpinner(spinnerText, ctx);

  try {
    const names = installPackageNames(args);
    const onProgress = (m: string) => {
      const colored = formatProgress(m, pm);
      out += m + "\n";
      spinner.update(colored);
    };

    const isDev = args.some(
      (a: string) =>
        a === "-D" || a === "--save-dev" || a === "--dev",
    );
    const noSave =
      opts?.persist === false ||
      args.some((a: string) => a === "--no-save");

    let registryUrl: string | undefined = resolveRegistry(_vol!, ctx.cwd, ctx.env);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--registry" && args[i + 1]) {
        registryUrl = args[i + 1];
        break;
      }
      if (a.startsWith("--registry=")) {
        registryUrl = a.slice("--registry=".length);
        break;
      }
    }

    let totalAdded = 0;
    if (names.length === 0) {
      const ir = await installer.installFromManifest(undefined, {
        withDevDeps: true,
        onProgress,
        registry: registryUrl,
      });
      totalAdded = ir.newPackages.length;
    } else {
      for (const n of names) {
        const ir = await installer.install(n, undefined, {
          persist: !noSave,
          persistDev: isDev && !noSave,
          onProgress,
          registry: registryUrl,
        });
        totalAdded += ir.newPackages.length;
      }
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const summary = formatInstallSummary(totalAdded, elapsed, pm);
    spinner.succeed(summary);
    out += `added ${totalAdded} packages in ${elapsed}s\n`;

    return { stdout: out, stderr: "", exitCode: 0, isShown };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    spinner.fail(`${A_RED}${msg}${A_RESET}`);
    return {
      stdout: out,
      stderr: formatErr(msg, pm),
      exitCode: 1,
      isShown,
    };
  }
}

// npm i -g: install into the global tree, then link the named packages'
// commands onto PATH
async function installGlobal(
  args: string[],
  ctx: ShellContext,
  pm: PkgManager,
  opts?: { persist?: boolean },
): Promise<ShellResult> {
  const names = installPackageNames(args).map(specPackageName);
  if (names.length === 0) {
    return { stdout: "", stderr: formatErr("-g needs a package name", pm), exitCode: 1 };
  }
  const result = await installPackages(args, globalContext(_vol!, ctx), pm, opts);
  if (result.exitCode !== 0) return result;
  let out = result.stdout;
  for (const name of names) {
    for (const cmd of linkGlobalBins(_vol!, name)) out += `linked ${cmd} -> ${name}\n`;
  }
  return { ...result, stdout: out };
}

// package name from an install spec: "pkg@^1", "@scope/pkg@1", "alias@npm:real@1"
function specPackageName(spec: string): string {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at > 0 ? spec.slice(0, at) : spec;
}

async function uninstallPackages(
  args: string[],
  ctx: ShellContext,
  pm: PkgManager = "npm",
): Promise<ShellResult> {
  if (hasGlobalFlag(args)) {
    const names = args.filter((a) => !a.startsWith("-"));
    for (const name of names) unlinkGlobalBins(_vol!, name);
    return uninstallPackages(withoutGlobalFlags(args), globalContext(_vol!, ctx), pm);
  }
  const names = args.filter((a) => !a.startsWith("-"));
  if (names.length === 0)
    return {
      stdout: "",
      stderr: formatErr("Must specify package to remove", pm),
      exitCode: 1,
    };

  let out = "";
  for (const name of names) {
    const pkgDir = `${ctx.cwd}/node_modules/${name}`.replace(/\/+/g, "/");
    if (_vol!.existsSync(pkgDir)) {
      try {
        removeDir(_vol!, pkgDir);
        const msg =
          pm === "bun"
            ? `${A_DIM}-${A_RESET} ${name}`
            : pm === "pnpm"
              ? `${A_RED}-${A_RESET} ${name}`
              : `removed ${name}`;
        out += msg + "\n";
      } catch (e) {
        return {
          stdout: out,
          stderr: formatErr(
            `Failed to remove ${name}: ${e instanceof Error ? e.message : String(e)}`,
            pm,
          ),
          exitCode: 1,
        };
      }
    } else {
      out += formatWarn(`${name} not installed`, pm);
    }

    const r = loadManifest(ctx.cwd);
    if (!("fail" in r)) {
      const pkg = r.pkg;
      let changed = false;
      if (pkg.dependencies?.[name]) {
        delete pkg.dependencies[name];
        changed = true;
      }
      if (pkg.devDependencies?.[name]) {
        delete pkg.devDependencies[name];
        changed = true;
      }
      if (changed) {
        const p = `${ctx.cwd}/package.json`.replace(/\/+/g, "/");
        _vol!.writeFileSync(p, JSON.stringify(pkg, null, 2));
      }
    }
  }

  return { stdout: out, stderr: "", exitCode: 0 };
}

async function listPackages(
  ctx: ShellContext,
  pm: PkgManager = "npm",
  args: string[] = [],
): Promise<ShellResult> {
  if (hasGlobalFlag(args)) ctx = globalContext(_vol!, ctx);
  const { DependencyInstaller } = await import("../packages/installer.js");
  const installer = new DependencyInstaller(_vol!, { cwd: ctx.cwd });
  const pkgs = installer.listInstalled();
  const entries = Object.entries(pkgs);
  if (entries.length === 0)
    return { stdout: `${A_DIM}(empty)${A_RESET}\n`, stderr: "", exitCode: 0 };

  const r = loadManifest(ctx.cwd);
  const label = !("fail" in r)
    ? `${r.pkg.name ?? "project"}@${r.pkg.version ?? "0.0.0"}`
    : ctx.cwd;

  let text = "";
  switch (pm) {
    case "npm":
      text += `${label} ${ctx.cwd}\n`;
      for (let i = 0; i < entries.length; i++) {
        const [n, v] = entries[i];
        const isLast = i === entries.length - 1;
        text += `${isLast ? "└──" : "├──"} ${n}@${A_DIM}${v}${A_RESET}\n`;
      }
      break;
    case "pnpm":
      text += `${A_DIM}Legend: production dependency, optional only, dev only${A_RESET}\n\n`;
      text += `${label} ${ctx.cwd}\n\n`;
      text += `${A_BOLD}dependencies:${A_RESET}\n`;
      for (const [n, v] of entries) text += `${n} ${A_DIM}${v}${A_RESET}\n`;
      break;
    case "yarn":
      text += `${A_BOLD}${label}${A_RESET}\n`;
      for (let i = 0; i < entries.length; i++) {
        const [n, v] = entries[i];
        const isLast = i === entries.length - 1;
        text += `${isLast ? "└─" : "├─"} ${n}@${A_CYAN}${v}${A_RESET}\n`;
      }
      break;
    case "bun":
      for (const [n, v] of entries) text += `${n}@${A_DIM}${v}${A_RESET}\n`;
      text += `\n${A_DIM}${entries.length} packages installed${A_RESET}\n`;
      break;
  }
  return { stdout: text, stderr: "", exitCode: 0 };
}

async function npmInitOrCreate(
  args: string[],
  sub: string,
  ctx: ShellContext,
): Promise<ShellResult> {
  const flags = args.filter((a) => a.startsWith("-"));
  const positional = args.filter((a) => !a.startsWith("-"));

  // npm create <pkg> / npm init <pkg> → npx create-<pkg>
  if (sub === "create" || (sub === "init" && positional.length > 0)) {
    const at = args.findIndex((a) => !a.startsWith("-"));
    const initializer = args[at]!;
    // what follows the initializer is its own, in the order given (npm
    // create vite app -- --template react): only npm's `--` is dropped
    const rest = args.slice(at + 1);
    const separator = rest.indexOf("--");
    const initializerArgs = separator >= 0 ? [...rest.slice(0, separator), ...rest.slice(separator + 1)] : rest;
    let pkgSpec: string;
    if (initializer.startsWith("@")) {
      // scoped: npm create @scope/pkg → npx @scope/create-pkg
      pkgSpec = initializer;
    } else {
      // vite@latest → create-vite@latest
      const atIdx = initializer.indexOf("@");
      if (atIdx > 0) {
        const name = initializer.slice(0, atIdx);
        const ver = initializer.slice(atIdx);
        pkgSpec = `create-${name}${ver}`;
      } else {
        pkgSpec = `create-${initializer}`;
      }
    }
    return npxExecute(["-y", pkgSpec, "--", ...initializerArgs], ctx);
  }

  // plain npm init [-y] → create package.json
  const p = `${ctx.cwd}/package.json`.replace(/\/+/g, "/");
  if (_vol!.existsSync(p)) {
    return {
      stdout: "",
      stderr: formatWarn("package.json already exists", "npm"),
      exitCode: 0,
    };
  }

  const isYes = flags.includes("-y") || flags.includes("--yes");
  const name = ctx.cwd.split("/").filter(Boolean).pop() || "my-project";

  const pkg: PackageManifest = {
    name,
    version: "1.0.0",
    description: "",
    main: "index.js",
    scripts: {
      test: 'echo "Error: no test specified" && exit 1',
      start: "node index.js",
    },
    keywords: [],
    author: "",
    license: "ISC",
  };

  _vol!.writeFileSync(p, JSON.stringify(pkg, null, 2));
  const out = isYes
    ? `Wrote to ${p}\n`
    : `Wrote to ${p}\n\n${JSON.stringify(pkg, null, 2)}\n`;
  return { stdout: out, stderr: "", exitCode: 0 };
}

async function npmInfo(
  args: string[],
  ctx: ShellContext,
): Promise<ShellResult> {
  const name = args[0];
  if (!name)
    return {
      stdout: "",
      stderr: formatErr("Usage: npm info <package>", "npm"),
      exitCode: 1,
    };

  const pkgJsonPath = `/node_modules/${name}/package.json`;
  if (_vol!.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(
        _vol!.readFileSync(pkgJsonPath, "utf8"),
      ) as PackageManifest;
      let out = `${pkg.name}@${pkg.version}\n`;
      if (pkg.description) out += `${pkg.description}\n`;
      if (pkg.license) out += `license: ${pkg.license}\n`;
      if (pkg.homepage) out += `homepage: ${pkg.homepage}\n`;
      if (pkg.dependencies) {
        out += "\ndependencies:\n";
        for (const [k, v] of Object.entries(pkg.dependencies))
          out += `  ${k}: ${v}\n`;
      }
      return { stdout: out, stderr: "", exitCode: 0 };
    } catch {
      /* fallthrough */
    }
  }

  // fall back to registry
  try {
    const { RegistryClient } = await import("../packages/registry-client.js");
    const client = new RegistryClient();
    const meta = await client.fetchManifest(name);
    const latest = meta["dist-tags"]?.latest;
    let out = `${name}@${latest ?? "unknown"}\n`;
    if (latest && meta.versions[latest]) {
      const ver = meta.versions[latest] as unknown as Record<string, unknown>;
      if (ver.description) out += `${ver.description}\n`;
      if (ver.license) out += `license: ${ver.license}\n`;
      if (ver.homepage) out += `homepage: ${ver.homepage}\n`;
    }
    return { stdout: out, stderr: "", exitCode: 0 };
  } catch (e) {
    return {
      stdout: "",
      stderr: formatErr(`Not found: ${name}`, "npm"),
      exitCode: 1,
    };
  }
}

async function npmCi(
  ctx: ShellContext,
  pm: PkgManager = "npm",
): Promise<ShellResult> {
  const lock = readPackageLock(_vol!, ctx.cwd);
  if (!lock || lock.packages.length === 0) {
    return {
      stdout: "",
      stderr: formatErr(
        "ci can only install packages with an existing package-lock.json",
        pm,
      ),
      exitCode: 1,
    };
  }
  const match = packageJsonDepsMatchLock(_vol!, ctx.cwd, lock.packages);
  if (!match.ok) {
    return {
      stdout: "",
      stderr: formatErr(`ci: ${match.reason}`, pm),
      exitCode: 1,
    };
  }

  try {
    const nm = `${ctx.cwd}/node_modules`.replace(/\/+/g, "/");
    if (_vol!.existsSync(nm)) removeDir(_vol!, nm);
  } catch {
    /* */
  }

  const { DependencyInstaller } = await import("../packages/installer.js");
  const snapshotCache = await getShellSnapshotCache();
  const installer = new DependencyInstaller(_vol!, {
    cwd: ctx.cwd,
    snapshotCache,
    deferPackSave: packSaveHandoff(),
  });
  const registryUrl = resolveRegistry(_vol!, ctx.cwd, ctx.env);
  let out = "";
  const isShown = ctx.writeStdout !== undefined;
  const spinner = createSpinner(`${A_DIM}npm ci${A_RESET}`, ctx);
  const startTime = Date.now();

  try {
    let totalAdded = 0;
    for (const pkg of lock.packages) {
      const ir = await installer.install(pkg.name, pkg.version, {
        persist: false,
        registry: registryUrl,
        lockEntry: {
          resolved: pkg.resolved,
          integrity: pkg.integrity,
        },
        onProgress: (m) => {
          out += m + "\n";
          spinner.update(formatProgress(m, pm));
        },
      });
      totalAdded += ir.newPackages.length;
    }
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    const summary = formatInstallSummary(totalAdded, elapsed, pm);
    spinner.succeed(summary);
    out += `added ${totalAdded} packages in ${elapsed}s\n`;
    return { stdout: out, stderr: "", exitCode: 0, isShown };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    spinner.fail(`${A_RED}${msg}${A_RESET}`);
    return { stdout: out, stderr: formatErr(msg, pm), exitCode: 1, isShown };
  }
}

// Direct node binary execution (shared by node command & npx)

// The tool package owning an entry script depends on esbuild (vite, tsx,
// tsup, vitest, ...): it will call esbuild early, so start esbuild-wasm on
// its own thread while the package's modules load rather than after. Only
// installed tools: a project's own script (`node server.js`) may never call
// esbuild, and an idle instance costs tens of MB.
function prewarmEsbuildFor(entry: string): void {
  if (!_vol || (globalThis as { __nodepodEsbuild?: unknown }).__nodepodEsbuild) return;
  if (!entry.includes("/node_modules/")) return;
  let dir = entry.slice(0, entry.lastIndexOf("/")) || "/";
  for (let depth = 0; depth < 6 && dir && dir !== "/"; depth++) {
    const manifestPath = dir + "/package.json";
    if (_vol.existsSync(manifestPath)) {
      try {
        const mf = JSON.parse(_vol.readFileSync(manifestPath, "utf8")) as PackageManifest & {
          optionalDependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
          peerDependenciesMeta?: Record<string, { optional?: boolean }>;
        };
        // an optional peer is only used if the project brings it (vite 8
        // lists esbuild so, and transforms with oxc): no instance for that
        const required = (name: string): boolean =>
          name in (mf.dependencies ?? {}) ||
          name in (mf.optionalDependencies ?? {}) ||
          (name in (mf.peerDependencies ?? {}) && !mf.peerDependenciesMeta?.[name]?.optional);
        if (required("esbuild") || required("esbuild-wasm")) prewarmEsbuild();
      } catch {
        /* unreadable manifest: nothing to prewarm */
      }
      return;
    }
    dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
  }
}

export async function executeNodeBinary(
  filePath: string,
  args: string[],
  ctx: ShellContext,
  opts?: {
    execArgv?: string[];
    /** The name it was started by, if that isn't "node". */
    argv0?: string;
    /** All of its stdin, when that is a pipe or a file. */
    input?: string;
    /** Its output is only for those who see it while it runs. */
    isStreamed?: boolean;
    workerThreadsOverride?: {
      isMainThread: boolean;
      parentPort: unknown;
      workerData: unknown;
      threadId: number;
    };
  },
): Promise<ShellResult> {
  if (!_vol) return { stdout: "", stderr: "Volume unavailable\n", exitCode: 1 };

  // (without a shell, whoever started this process sees its output)
  const showOut = ctx.writeStdout ?? ((text: string) => { if (!ctx.stdoutCaptured) getStdoutSink()?.(text); });
  const showErr = ctx.writeStderr ?? ((text: string) => { if (!ctx.stderrCaptured) getStderrSink()?.(text); });

  const rawPath = filePath.startsWith("/")
    ? filePath
    : `${ctx.cwd}/${filePath}`.replace(/\/+/g, "/");

  // resolve entry file: exact path, then extensions, then directory index
  let resolved = "";
  if (_vol.existsSync(rawPath) && !_vol.statSync(rawPath).isDirectory()) {
    resolved = rawPath;
  } else {
    const exts = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"];
    for (const ext of exts) {
      if (_vol.existsSync(rawPath + ext)) { resolved = rawPath + ext; break; }
    }
    if (!resolved) {
      // try as directory with index file
      const dirPath = rawPath.endsWith("/") ? rawPath : rawPath + "/";
      for (const idx of ["index.js", "index.mjs", "index.ts", "index.cjs"]) {
        if (_vol.existsSync(dirPath + idx)) { resolved = dirPath + idx; break; }
      }
    }
  }

  if (!resolved) {
    const errMsg = `Cannot locate module '${rawPath}'\n`;
    showErr(errMsg);
    return {
      stdout: "",
      stderr: errMsg,
      exitCode: 1,
    };
  }

  prewarmEsbuildFor(resolved);

  let out = "";
  let err = "";
  let didExit = false;
  let code = 0;
  const outputLimit = ctx.limits?.maxOutputBytes ?? 4 * 1024 * 1024;
  let outputLimitExceeded = false;

  const pushOut = (s: string): boolean => {
    if (opts?.isStreamed) {
      showOut(s);
      return true;
    }
    if (out.length + err.length + s.length > outputLimit) {
      outputLimitExceeded = true;
      out = "";
      err = `shell: output exceeds ${outputLimit} bytes\n`;
      throw new Error(`shell: output exceeds ${outputLimit} bytes`);
    }
    out += s;
    showOut(s);
    return true;
  };
  const pushErr = (s: string): boolean => {
    if (opts?.isStreamed) {
      showErr(s);
      return true;
    }
    if (outputLimitExceeded) return false;
    if (out.length + err.length + s.length > outputLimit) {
      outputLimitExceeded = true;
      err = `shell: output exceeds ${outputLimit} bytes\n`;
      return false;
    }
    err += s;
    showErr(s);
    return true;
  };

  // ScriptEngine's module wrapper overwrites globalThis.process -- save and restore
  const savedProcess = (globalThis as any).process;

  // isolate this script's HandleRegistry from the outer (vitest/host) process.
  // without this, any setTimeout the host schedules ends up in the same
  // _globalRegistry the wait loop inspects, so outer timers count as live
  // handles and we block forever waiting for a drain that won't come. still
  // inherit streaming config so stdout/stderr/resize keep working.
  const prevCtx = getActiveContext();
  const localCtx = createProcessContext({
    volume: _vol,
    cwd: ctx.cwd,
    env: ctx.env,
  });
  const executionSignal = localCtx.abortController.signal;
  localCtx.stdoutSink = ctx.writeStdout ?? prevCtx?.stdoutSink ?? _stdoutSink;
  localCtx.stderrSink = ctx.writeStderr ?? prevCtx?.stderrSink ?? _stderrSink;
  localCtx.liveStdin = prevCtx?.liveStdin ?? _liveStdin;
  localCtx.termCols = prevCtx?.termCols ?? _termCols;
  localCtx.termRows = prevCtx?.termRows ?? _termRows;
  // Propagate cancellation from every relevant parent signal and remove the
  // listeners when this virtual process exits. Reusing a worker for many
  // shell commands must not accumulate abort listeners.
  const parentSignals = [
    prevCtx?.abortController.signal,
    _haltSignal,
    ctx.signal,
  ].filter((signal): signal is AbortSignal => !!signal);
  const parentSignalCleanups: Array<() => void> = [];
  for (const parentSignal of new Set(parentSignals)) {
    const abortChild = () => localCtx.abortController.abort(parentSignal.reason);
    if (parentSignal.aborted) abortChild();
    else {
      parentSignal.addEventListener("abort", abortChild, { once: true });
      parentSignalCleanups.push(() => parentSignal.removeEventListener("abort", abortChild));
    }
  }
  setActiveContext(localCtx);

  try {
  const sandbox = new ScriptEngine(_vol, {
    cwd: ctx.cwd,
    env: ctx.env,
    hasWholeEnv: _place.hasWholeEnv,
    enableSharedArrayBuffer: _sabEnabled,
    // shared per-realm LRU: bounds memory and lets repeat runs reuse transforms
    transformCache: getWorkerTransformCache() as unknown as Map<string, string>,
    onConsole: (m: string, cArgs: unknown[]) => {
      // filter out process.exit sentinel errors logged by library code
      if (cArgs.length === 1) {
        const a = cArgs[0];
        if (isExitSentinel(a)) return;
        // a library may have stringified the sentinel before logging
        // (e.g. console.error(String(err))). message format is stable
        // so matching on toString is fine. worst case we swallow a user
        // log line that happens to start with the same prefix.
        if (typeof a === "string" && a.startsWith("Error: Process exited with code")) return;
      }
      const line = utilFormat(...cArgs) + "\n";
      if (m === "error" || m === "warn") pushErr(line);
      else pushOut(line);
    },
    onStdout: pushOut,
    onStderr: pushErr,
    workerThreadsOverride: opts?.workerThreadsOverride,
  });

  const proc = sandbox.getProcess();

  // sync shell cwd when process.chdir() is called (create-next-app etc. depend on this)
  proc._chdirHook = (dir: string) => {
    if (_shell) _shell.setCwd(dir);
  };

  // resolves when proc.exit() is called. the wait loop races this against
  // drainPromise/haltPromise so an exit() from an event handler (e.g.
  // vite's `q` shortcut) wakes the loop right away instead of waiting
  // for the next handle drain.
  let exitResolve!: () => void;
  const exitPromise = new Promise<void>((r) => { exitResolve = r; });

  proc.exit = ((arg?: number) => {
    // no argument: exit with process.exitCode, as node does (vitest sets it
    // after a failed run, then calls process.exit() when closing times out)
    const c =
      typeof arg === "number"
        ? arg
        : typeof proc.exitCode === "number"
          ? proc.exitCode
          : 0;
    proc.exitCode = c;
    // suppress tear-down when dev servers are active (SES/error handlers call exit(1) but we want to keep serving)
    if (getAllServers().size > 0 && c !== 0) {
      proc.exitCode = c;
      return;
    }
    if (!didExit) {
      didExit = true;
      code = c;
      proc.emit("exit", c);
      exitResolve();
    }
    // always throw to halt. matches real node process.exit() which
    // terminates immediately. TLA .catch and try/catch use isExitSentinel()
    // to detect and suppress this unwind.
    throw new ProcessExitSentinel(c);
  }) as (c?: number) => never;

  proc.argv = [MOCK_PROCESS.EXEC_PATH, ...(isEvalScriptPath(resolved) ? [] : [resolved]), ...args];
  proc.argv0 = opts?.argv0 ?? "node";
  proc.execArgv = opts?.execArgv?.slice() ?? [];
  if (_place.pid !== undefined) proc.pid = _place.pid;
  if (_place.parentPid !== undefined) proc.ppid = _place.parentPid;

  // A signal is for the program's listeners. Without any it ends the program,
  // which then has no 'exit' event.
  let endedBy: string | undefined;
  const endBySignal = (signal: string): void => {
    if (didExit || !endsProcess(signal)) return;
    didExit = true;
    code = signalExitCode(signal);
    endedBy = signal;
    exitResolve();
  };
  const receiveSignal = (signal: string): void => {
    if (didExit) return;
    if (signal === "SIGKILL" || proc.listenerCount(signal) === 0) {
      endBySignal(signal);
      return;
    }
    try {
      proc.emit(signal, signal, signalNumber(signal));
    } catch (error) {
      if (!isExitSentinel(error)) throw error;
    }
  };
  proc._signalHook = (signal) => {
    if (signal !== "SIGKILL" && proc.listenerCount(signal) > 0) {
      // (they hear it later, as from any other process)
      _nativeSetTimeout(() => receiveSignal(signal), 0);
      return;
    }
    endBySignal(signal);
    if (didExit) throw new ProcessExitSentinel(code);
  };
  if (!opts?.workerThreadsOverride) {
    const heard = new Set<string>();
    proc.on("newListener", (event: unknown) => {
      if (typeof event !== "string" || !signalNumber(event) || heard.has(event)) return;
      heard.add(event);
      _processControl?.listensTo([...heard]);
    });
    proc.on("removeListener", (event: unknown) => {
      if (typeof event !== "string" || !heard.has(event) || proc.listenerCount(event) > 0) return;
      heard.delete(event);
      _processControl?.listensTo([...heard]);
    });
  }
  const program: RunningProgram = {
    listensTo: (signal) => proc.listenerCount(signal) > 0,
    kill: (signal = "SIGTERM") => {
      receiveSignal(signal);
      return true;
    },
  };
  ctx.programs?.add(program);

  // The channel to the process that forked this one keeps it alive while it
  // listens to it. A thread's messages are for its parentPort instead.
  const channel = opts?.workerThreadsOverride ? null : _parentChannel;
  let receiver: IpcReceiver | null = null;
  if (channel) {
    let handle: Handle | null = getRegistry().register("IPCChannel", { refed: false });
    const transport: IpcTransport = {
      send: channel.transport.send,
      close() {
        handle?.close();
        handle = null;
        channel.transport.close();
      },
      ref: () => void handle?.ref(),
      unref: () => void handle?.unref(),
      fd: 3,
    };
    receiver = setupParentChannel(proc, transport, channel.serialization);
  }

  if (opts?.input !== undefined) {
    if (opts.input) proc.stdin._feedData(textToBytes(opts.input));
    proc.stdin._feedEnd();
  }

  const prevLiveStdin = _liveStdin;
  // capture locally -- the module-level _haltSignal gets cleared by clearStreamingCallbacks()
  // while this ENB's wait loop may still be running
  const myHaltSignal = getHaltSignal();
  if (myHaltSignal) {
    // (one that is a pipe to the parent or a file is no terminal)
    proc.stdin.isTTY = _isTTY.stdin;
    proc.stdout.isTTY = _isTTY.stdout;
    proc.stderr.isTTY = _isTTY.stderr;
    if (_isTTY.stdout || _isTTY.stderr) {
      // sync terminal dimensions for TUI libraries
      const cols = getTermCols();
      const rows = getTermRows();
      proc.stdout.columns = cols;
      proc.stdout.rows = rows;
      proc.stderr.columns = cols;
      proc.stderr.rows = rows;
    }
    // stdin intentionally skipped -- real Node's tty.ReadStream has no
    // columns/rows/resize, TUIs watch process.stdout for dimensions
    proc.stdin.setRawMode = (flag: boolean) => {
      proc.stdin.isRaw = !!flag;
      // notify terminal so it switches echo mode
      if (_rawModeChangeCb) _rawModeChangeCb(!!flag);
      return proc.stdin;
    };
    _liveStdin = proc.stdin;
    // also update context's liveStdin
    const ctx = getActiveContext();
    if (ctx) ctx.liveStdin = proc.stdin;
    // input typed before the script started; process.stdin queues it until a reader attaches
    _handOverStdinBacklog(proc.stdin);

    // register with the resize broadcaster so live SIGWINCH-style updates
    // reach the running script's process.stdout / stderr / stdin
    _activeProcs.add(proc as any);
  }

  // avoid duplicate output when same error fires as both 'error' and 'unhandledrejection'
  const handledErrors = new WeakSet<object>();

  // node ends the process with code 1 on an unhandled rejection or uncaught
  // exception nobody listens for. keep the one exception proc.exit() already
  // makes: a live dev server keeps serving and only records the code, so a
  // plugin's stray rejection doesn't take the preview down.
  const fatalError = () => {
    if (getAllServers().size > 0) {
      if (typeof (proc as any).exitCode !== "number") proc.exitCode = 1;
      return;
    }
    if (didExit) return;
    didExit = true;
    code = 1;
    try { proc.emit("exit", 1); } catch { /* ignore */ }
    exitResolve();
  };

  const rejHandler = (ev: PromiseRejectionEvent) => {
    ev.preventDefault();
    const r = ev.reason;
    if (isExitSentinel(r)) {
      return;
    }
    // mark as handled so errHandler doesn't double-log
    if (r != null && typeof r === "object") handledErrors.add(r);
    try {
      const hasHandler = proc.listenerCount
        ? proc.listenerCount("unhandledRejection") > 0
        : false;
      proc.emit("unhandledRejection", r, ev.promise);
      if (hasHandler) return;
    } catch { /* ignore */ }
    pushErr(formatUnhandledRejection(r));
    fatalError();
  };
  const errHandler = (ev: ErrorEvent) => {
    ev.preventDefault();
    const e = ev.error ?? new Error(ev.message || "Unknown error");
    if (isExitSentinel(e)) {
      return;
    }
    // same error may fire on both unhandledrejection and error, dedupe.
    if (e != null && typeof e === "object" && handledErrors.has(e)) return;
    if (e != null && typeof e === "object") handledErrors.add(e);
    // webpack and friends register uncaughtException handlers for graceful recovery
    try {
      const hasUncaught = proc.listenerCount
        ? proc.listenerCount("uncaughtException") > 0
        : false;
      proc.emit("uncaughtException", e);
      if (hasUncaught) return;
    } catch { /* ignore */ }
    // if there's an unhandledRejection listener, it'll handle this, don't double-log
    try {
      const hasRej = proc.listenerCount
        ? proc.listenerCount("unhandledRejection") > 0
        : false;
      if (hasRej) return;
    } catch { /* ignore */ }
    pushErr(formatUncaught(e));
    fatalError();
  };
  // browser and Worker globalThis has addEventListener, node-test doesn't.
  // (from the start: what the program throws in its first callbacks counts too)
  const hasGlobalEvents = typeof (globalThis as any).addEventListener === "function";
  if (hasGlobalEvents) {
    // (stays: an async function that called process.exit() rejects afterwards)
    (globalThis as any).addEventListener("unhandledrejection", ignoreExitRejection);
    (globalThis as any).addEventListener("unhandledrejection", rejHandler);
    (globalThis as any).addEventListener("error", errHandler);
  }

  let tlaSettled = false;
  // wake the loop on TLA settle so we don't have to poll
  let tlaResolve!: () => void;
  const tlaDonePromise = new Promise<void>((r) => { tlaResolve = r; });

  sandbox
    .runFileTLA(
      resolved,
      isEvalScriptPath(resolved) ? { resolveDir: ctx.cwd, sourceName: "[eval]", hasBuiltins: true } : undefined,
    )
    .catch((e) => {
      if (isExitSentinel(e)) {
        return;
      }
      pushErr(formatUncaught(e));
      if (!didExit) {
        didExit = true;
        code = 1;
      }
    })
    .finally(() => {
      tlaSettled = true;
      tlaResolve();
    });
  // (what the parent has done already comes now: the program had to run first, to listen to it)
  if (receiver && !didExit) setParentReceiver(receiver);

  const cleanup = () => {
    ctx.programs?.delete(program);
    if (channel) setParentReceiver(null);
    if (savedProcess) (globalThis as any).process = savedProcess;
    if (hasGlobalEvents) {
      (globalThis as any).removeEventListener("unhandledrejection", rejHandler);
      (globalThis as any).removeEventListener("error", errHandler);
    }
  };

  // process.exit() called synchronously -- bail
  if (didExit) {
    cleanup();
    return { stdout: outputLimitExceeded ? "" : out, stderr: err, exitCode: outputLimitExceeded ? 1 : code, signal: endedBy };
  }

  // yield once before the first wait-loop decision. crossing a macrotask
  // boundary drains the whole microtask queue, which lets deep await chains
  // (common in create-qwik style CLIs: await a; await b; await c; finally
  // setTimeout) reach their Handle-registering point before we check
  // activeRefedCount.
  await new Promise<void>((r) => _nativeSetTimeout(r, 0));

  // node exit rule, libuv parity: the loop is alive iff TLA is pending or
  // activeRefedCount > 0. no timeouts, no output heuristics. every async
  // primitive refs its own Handle and we trust the counter.
  const registry = getRegistry();
  const shouldStayAlive = (): boolean => {
    if (!tlaSettled) return true;
    return registry.activeRefedCount() > 0;
  };

  // resolve the tentative exit code node-style: explicit process.exit(c)
  // wins, otherwise process.exitCode (user-settable), otherwise 0.
  const currentCode = (): number => {
    if (didExit) return code;
    const ec = (proc as any).exitCode;
    return typeof ec === "number" ? ec : 0;
  };

  // beforeExit state carries across fast-path and wait-loop exits. reset to
  // false whenever activeRefedCount > 0 again so each drain-to-zero cycle
  // can fire it (matches node's SpinEventLoop).
  let beforeExitEmitted = false;
  const emitBeforeExitOnce = async () => {
    if (beforeExitEmitted) return;
    beforeExitEmitted = true;
    const beforeCode = currentCode();
    // proc.emit is sync. if a handler calls process.exit() it throws the
    // sentinel, let didExit propagate and bail without emitting further.
    try {
      proc.emit("beforeExit", beforeCode);
    } catch (e) {
      if (isExitSentinel(e)) {
        return;
      }
      // other handler errors: swallow (matches node's exit-time semantics)
    }
    try {
      await registry.emitBeforeExit(beforeCode);
    } catch (e) {
      if (isExitSentinel(e)) {
        return;
      }
    }
    // full drain via a native setTimeout(0). queueMicrotask only covers
    // one microtask step, but await chains keep queueing more microtasks.
    // setTimeout(0) crosses a macrotask boundary and forces V8 to flush
    // every pending microtask before resuming us. using the NATIVE
    // setTimeout (captured before patching) means this yield doesn't
    // register a tracked Handle that would inflate the refed count.
    await new Promise<void>((r) => _nativeSetTimeout(r, 0));
  };

  // fast path: script finished synchronously with nothing scheduled.
  // still emit beforeExit; handlers may schedule more work and if they
  // do we fall through into the real wait loop below.
  if (!myHaltSignal && !shouldStayAlive()) {
    if (!didExit) await emitBeforeExitOnce();
    if (!didExit && !shouldStayAlive()) {
      const finalCode = currentCode();
      // emit 'exit' on natural drain. node fires it once, whether the
      // loop drained naturally or process.exit() was called. the exit()
      // path already emitted it from the proc.exit override.
      try { proc.emit("exit", finalCode); } catch { /* ignore */ }
      cleanup();
      return {
        stdout: outputLimitExceeded ? "" : out,
        stderr: err,
        exitCode: outputLimitExceeded ? 1 : finalCode,
      };
    }
    // a beforeExit handler revived the loop, fall through to the wait loop
    if (shouldStayAlive()) beforeExitEmitted = false;
  }

  try {
    // resolves when Ctrl+C / signal fires
    const haltPromise = executionSignal
      ? new Promise<void>((r) => {
          if (executionSignal.aborted) { r(); return; }
          executionSignal.addEventListener("abort", () => r(), { once: true });
        })
      : null;

    // event-driven wait loop. wake sources:
    //   drainPromise: activeRefedCount transitions to 0
    //   tlaDonePromise: top-level-await settles
    //   haltPromise: Ctrl+C / SIGINT
    //   exitPromise: process.exit() from anywhere (including async handlers
    //     like vite's `q` shortcut). without this, an exit() from a handler
    //     that runs while we're awaiting drainPromise wouldn't wake us until
    //     drain happens, which might never happen if readline/stdin keep
    //     the loop alive.
    // on any wake, check if we should still be alive. if not, emit beforeExit,
    // let handlers schedule more work, re-check, exit if truly drained.

    while (!didExit && !executionSignal.aborted) {
      // TLA still pending, wait for it (or drain/halt/exit).
      if (!tlaSettled) {
        const racers: Promise<unknown>[] = [tlaDonePromise, exitPromise];
        if (haltPromise) racers.push(haltPromise);
        if (registry.activeRefedCount() > 0) {
          racers.push(registry.drainPromise());
        } else {
          // nothing tracked is refed but the TLA is still pending on a
          // promise we can't see (Blob/Response body reads, fetch bodies,
          // WebAssembly compiles, ...). those settle from browser tasks, so
          // yield a real macrotask before re-checking. drainPromise() is
          // already resolved here, and racing it would spin this loop on
          // microtasks forever, starving every task in the worker: body
          // reads never complete and the kill/abort message is never seen.
          racers.push(new Promise<void>((r) => _nativeSetTimeout(r, 4)));
        }
        await Promise.race(racers);
        continue;
      }

      // TLA has settled. Check live handles.
      if (registry.activeRefedCount() === 0) {
        if (!beforeExitEmitted) {
          await emitBeforeExitOnce();
          if (didExit || executionSignal.aborted) break;
          if (registry.activeRefedCount() > 0) {
            // a beforeExit handler revived us, reset for the next drain
            beforeExitEmitted = false;
            continue;
          }
        }
        // Handles may close in the same turn as promise continuations that
        // still need to run (e.g. await preloadSqlite() in an async script).
        await new Promise<void>((r) => _nativeSetTimeout(r, 0));
        if (registry.activeRefedCount() > 0) {
          beforeExitEmitted = false;
          continue;
        }
        break;
      }

      // something is refed, wait for drain/halt/exit.
      const racers: Promise<unknown>[] = [registry.drainPromise(), exitPromise];
      if (haltPromise) racers.push(haltPromise);
      await Promise.race(racers);

      // if anything was scheduled while draining, allow beforeExit to fire
      // again on the next drain-to-zero cycle
      if (registry.activeRefedCount() > 0) beforeExitEmitted = false;
    }

    const finalCode = currentCode();
    // emit 'exit' on natural drain. process.exit() path already emitted
    // it from proc.exit, so skip if didExit is true.
    if (!didExit) {
      try { proc.emit("exit", finalCode); } catch { /* ignore */ }
    }
    return {
      stdout: outputLimitExceeded ? "" : out,
      stderr: err,
      exitCode: executionSignal.aborted ? 130 : outputLimitExceeded ? 1 : finalCode,
      signal: endedBy,
    };
  } finally {
    cleanup();
    // defuse proc.exit so floating promises don't throw unhandled rejections
    proc.exit = (() => {}) as unknown as (c?: number) => never;
    _liveStdin = prevLiveStdin;
    const ctxRestore = getActiveContext();
    if (ctxRestore) ctxRestore.liveStdin = prevLiveStdin;
    _activeProcs.delete(proc as any);
    closeAllServers();
    disposeAllTimers();
    getRegistry().closeAll();
    for (const cleanupParentSignal of parentSignalCleanups) cleanupParentSignal();
  }
  } finally {
    // restore outer process context. must happen AFTER the inner finally
    // has closed this script's registry and restored streaming callbacks.
    // reached from every exit path including early returns and thrown
    // errors from ScriptEngine construction.
    setActiveContext(prevCtx);
  }
}

async function npxExecute(
  params: string[],
  ctx: ShellContext,
): Promise<ShellResult> {
  if (!_vol) return { stdout: "", stderr: "Volume unavailable\n", exitCode: 1 };

  // parse npx flags
  let autoInstall = true;
  let installPkg: string | null = null;
  const filteredParams: string[] = [];
  let separatorSeen = false;

  for (let i = 0; i < params.length; i++) {
    // npm's option parser takes the first `--` for itself
    if (params[i] === "--" && !separatorSeen) {
      separatorSeen = true;
      continue;
    }
    // from the command on, every argument is the command's own
    if (separatorSeen || filteredParams.length > 0) {
      filteredParams.push(params[i]);
      continue;
    }
    if (params[i] === "-y" || params[i] === "--yes") {
      autoInstall = true;
      continue;
    }
    if (params[i] === "-n" || params[i] === "--no") {
      autoInstall = false;
      continue;
    }
    if (
      (params[i] === "-p" || params[i] === "--package") &&
      i + 1 < params.length
    ) {
      installPkg = params[++i];
      continue;
    }
    if (params[i] === "--help" || params[i] === "-h") {
      return {
        stdout:
          `${A_BOLD}Usage:${A_RESET} npx [options] <command> [args...]\n\n` +
          `${A_BOLD}Options:${A_RESET}\n` +
          `  ${A_CYAN}-y${A_RESET}, ${A_CYAN}--yes${A_RESET}       Auto-confirm install\n` +
          `  ${A_CYAN}-n${A_RESET}, ${A_CYAN}--no${A_RESET}        Don't install if not found\n` +
          `  ${A_CYAN}-p${A_RESET}, ${A_CYAN}--package${A_RESET}   Specify package to install\n` +
          `  ${A_CYAN}--${A_RESET}              Separator for command args\n`,
        stderr: "",
        exitCode: 0,
      };
    }
    filteredParams.push(params[i]);
  }

  let pkgSpec = filteredParams[0];
  if (!pkgSpec) {
    return {
      stdout: "",
      stderr: formatErr("missing command", "npm"),
      exitCode: 1,
    };
  }

  let cmdName: string;
  let version: string | undefined;
  if (pkgSpec.startsWith("@")) {
    // scoped: @scope/name or @scope/name@version
    const rest = pkgSpec.slice(1);
    const atIdx = rest.indexOf("@");
    if (atIdx > 0 && rest.indexOf("/") < atIdx) {
      cmdName = "@" + rest.slice(0, atIdx);
      version = rest.slice(atIdx + 1);
    } else {
      cmdName = pkgSpec;
    }
  } else {
    const atIdx = pkgSpec.indexOf("@");
    if (atIdx > 0) {
      cmdName = pkgSpec.slice(0, atIdx);
      version = pkgSpec.slice(atIdx + 1);
    } else {
      cmdName = pkgSpec;
    }
  }

  // -p overrides the package to install
  const actualPkg = installPkg || pkgSpec;
  const actualPkgName = installPkg
    ? installPkg.replace(/@[^@/]+$/, "").replace(/^@/, "")
    : cmdName;

  let resolvedBin = findBinary(cmdName, _vol, ctx.cwd);

  // not found locally -- try installing (npx must not mutate package.json)
  if (!resolvedBin && autoInstall) {
    const installResult = await installPackages([actualPkg], ctx, "npm", {
      persist: false,
    });
    if (installResult.exitCode !== 0) return installResult;
    resolvedBin = findBinary(cmdName, _vol, ctx.cwd);
  }

  if (!resolvedBin) {
    return {
      stdout: "",
      stderr: `npx: command '${cmdName}' not found\n`,
      exitCode: 1,
    };
  }

  // run directly via node handler to avoid shell re-parsing mangling arguments
  return executeNodeBinary(resolvedBin, filteredParams.slice(1), ctx);
}

function findBinary(
  name: string,
  vol: MemoryVolume,
  cwd?: string,
): string | null {
  const cleanName = name.startsWith("@") ? name : name;
  const shortName = cleanName.includes("/")
    ? cleanName.split("/").pop()!
    : cleanName;

  // cwd-local first, then root fallback
  const searchRoots =
    cwd && cwd !== "/"
      ? [`${cwd}/node_modules`, `/node_modules`]
      : [`/node_modules`];

  for (const nmDir of searchRoots) {
    // check package.json bin field for the real JS entry point
    const pkgJsonPath = `${nmDir}/${cleanName}/package.json`;
    if (vol.existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(
          vol.readFileSync(pkgJsonPath, "utf8") as string,
        ) as PackageManifest;
        if (pkg.bin) {
          if (typeof pkg.bin === "string") {
            return `${nmDir}/${cleanName}/${pkg.bin}`;
          }
          if (typeof pkg.bin === "object") {
            const binMap = pkg.bin as Record<string, string>;
            const binEntry =
              binMap[shortName] ||
              binMap[cleanName] ||
              Object.values(binMap)[0];
            if (binEntry) return `${nmDir}/${cleanName}/${binEntry}`;
          }
        }
        // fallback to main
        if (pkg.main) return `${nmDir}/${cleanName}/${pkg.main}`;
      } catch {
        /* ignore */
      }
    }

    // .bin stubs -- resolve through to the actual JS target they reference
    const binPath = `${nmDir}/.bin/${name}`;
    if (vol.existsSync(binPath)) {
      try {
        const stub = vol.readFileSync(binPath, "utf8");
        // stubs look like: node "/node_modules/pkg/index.js" "$@"
        const match = stub.match(/node\s+"([^"]+)"/);
        if (match && vol.existsSync(match[1])) return match[1];
      } catch {
        /* ignore */
      }
    }
  }

  return null;
}

// What programs get

setProcessHost(host);

/** `process.kill` for other processes: null if there is no such process. */
function killProcess(pid: number, signal: string | 0): boolean | null {
  // (this doesn't count as child.kill())
  const child: any = pid > 0 && findChild(pid);
  if (child) return child._handle?.kill(signal) === null;
  return _processControl ? _processControl.kill(pid, signal) : null;
}
setProcessKillRouter(killProcess);

export {
  ChildProcess,
  exec,
  execFile,
  execFileSync,
  execSync,
  fork,
  getUnsupportedNativeExecutableMessage,
  promises,
  shellCommandFromArgv,
  shellQuote,
  spawn,
  spawnSync,
};

export default childProcess;
