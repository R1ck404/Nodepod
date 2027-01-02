// The class ChildProcess, and what a child's stdin, stdout and stderr can be.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md). Starting the process
// itself is up to the ProcessHost.

import { Buffer } from "../polyfills/buffer.js";
import { EventEmitter } from "../polyfills/events.js";
import { inspect } from "../polyfills/inspect.js";
import { TcpSocket } from "../polyfills/net.js";
import { setImmediate as scheduleImmediate } from "../polyfills/timers.js";
import { invalidArgType, invalidArgValue, nodeError, requireObject, requireString } from "./argument-errors.js";
import { withName } from "./class-names.js";
import { disposeSymbol } from "./dispose-symbols.js";
import { getRegistry, type Handle } from "./event-loop.js";
import { setupChannel, type IpcReceiver, type IpcSerialization } from "./ipc-channel.js";
import { nextTick } from "./next-tick.js";
import { requireSignalName } from "./signals.js";
import { makeCallError, type SystemError } from "./system-error.js";

/** What starts processes: child_process.ts, which knows the shell and the workers. */
export interface ProcessHost {
  /** Starts one, or gives the name of the error that kept it from starting (ENOENT). */
  start(options: ProcessOptions, events: ProcessEvents): RunningProcess | string;
  /** Runs one while this process waits. */
  runSync(options: ProcessOptions): SyncOutcome;
}

export interface ProcessOptions {
  file: string;
  /** With the name of the program first. */
  args: string[];
  cwd?: string;
  uid?: number | null;
  gid?: number | null;
  env: Record<string, string>;
  stdio: Stdio[];
  detached: boolean;
  serialization?: IpcSerialization;
  /** It is `exec` that wants it: a command line. */
  isCommandLine?: boolean;
  timeout?: number;
  maxBuffer?: number;
  killSignal?: string;
}

export interface ProcessEvents {
  message(message: unknown): void;
  disconnect(): void;
  /** `signal` is what ended it, if it didn't end itself. */
  exit(code: number, signal: string | null): void;
  /** It couldn't be started after all. */
  error(error: string | Error): void;
}

export interface RunningProcess {
  pid: number;
  /** Whether the signal reached it. */
  kill(signal: string | 0): boolean;
  send?(message: unknown): void;
  disconnect?(): void;
}

export interface SyncOutcome {
  pid: number;
  status: number | null;
  signal: string | null;
  /** By stream, for those that were pipes. */
  output: Array<Uint8Array | null> | null;
  /** The name of the system's error. */
  error?: string;
}

let host: ProcessHost | null = null;
export function setProcessHost(value: ProcessHost): void {
  host = value;
}

// Streams

const PIPE_SIZE = 64 * 1024;

/** This process's end of a pipe to a child. */
export class Pipe {
  /** What the child gets: the host sets these. */
  onwrite: ((data: Uint8Array) => void) | null = null;
  onshutdown: (() => void) | null = null;
  private waiting: Array<Uint8Array | null> = [];
  private socket: TcpSocket | null = null;
  private written: Array<Uint8Array | null> | null = [];
  /** How much is in the pipe, as far as this process knows. */
  private filled = 0;

  /** Output of the child. */
  receive(data: Uint8Array): void {
    if (this.socket) this.socket._feedData(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    else this.waiting.push(data);
  }
  /** The child has closed its end. */
  end(): void {
    if (this.socket) this.socket._feedEnd();
    else this.waiting.push(null);
  }

  /** From now on input goes to the child. */
  open(write: (data: Uint8Array) => void, end: () => void): void {
    this.onwrite = write;
    this.onshutdown = end;
    const written = this.written ?? [];
    this.written = null;
    for (const data of written) data ? write(data) : end();
  }

  /** The stream programs see. `child.stdin` can't be read. */
  connect(readable: boolean): TcpSocket {
    const socket: any = new TcpSocket({ readable });
    socket._handle = this;
    socket.connecting = false;
    socket.readyState = readable ? "open" : "writeOnly";
    socket.localAddress = socket.localPort = undefined;
    socket._read = () => {};
    socket._write = (chunk: Uint8Array | string, encoding: BufferEncoding, done: () => void) => {
      const data = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
      socket.bytesWritten += data.byteLength;
      if (this.written) this.written.push(data);
      else this.onwrite?.(data);
      this.filled += data.byteLength;
      if (this.filled < PIPE_SIZE) return done();
      // (who writes a lot has to wait for the child now and then)
      scheduleImmediate(() => {
        this.filled = 0;
        done();
      });
    };
    socket._final = (done: () => void) => {
      if (this.written) this.written.push(null);
      else this.onshutdown?.();
      done();
    };
    const destroy = socket._destroy;
    socket._destroy = (error: Error | null, done: (error: Error | null) => void) => {
      // (the child sees the end of its input)
      if (!socket.writableFinished) this.onshutdown?.();
      socket._handle = null;
      destroy.call(socket, error, done);
    };
    this.socket = socket;
    for (const data of this.waiting.splice(0)) data ? this.receive(data) : this.end();
    return socket;
  }

  close(): void {}
  readStart(): void {}
  readStop(): void {}
}
withName("Pipe", Pipe);

export interface Stdio {
  type: "pipe" | "overlapped" | "ignore" | "inherit" | "fd" | "wrap";
  /** For a pipe. */
  handle?: Pipe;
  ipc?: boolean;
  /** Of this process, for "inherit" and "fd". */
  fd?: number;
  /** For "wrap": a stream of this process that the child uses too. */
  stream?: any;
  socket?: TcpSocket;
  /** What the child reads, when this process waits for it. */
  input?: Uint8Array | string;
}

const kIsUsedAsStdio = Symbol("kIsUsedAsStdio");

export function stdioStringToArray(stdio: string, channel?: string): any[] {
  const options: any[] = [];
  if (stdio === "ignore" || stdio === "overlapped" || stdio === "pipe") options.push(stdio, stdio, stdio);
  else if (stdio === "inherit") options.push(0, 1, 2);
  else throw invalidArgValue("stdio", stdio);
  if (channel) options.push(channel);
  return options;
}

const isSocket = (value: any): boolean => value instanceof TcpSocket;

export function getValidStdio(stdio: any, sync: boolean): { stdio: Stdio[]; ipc?: Pipe; ipcFd?: number } {
  let ipc: Pipe | undefined;
  let ipcFd: number | undefined;
  if (typeof stdio === "string") stdio = stdioStringToArray(stdio);
  else if (!Array.isArray(stdio)) throw invalidArgValue("stdio", stdio);
  // (Node adds them to the program's own array too)
  while (stdio.length < 3) stdio.push(undefined);

  const entries: Stdio[] = [];
  for (let i = 0; i < stdio.length; i++) {
    const wanted = stdio[i] ?? (i < 3 ? "pipe" : "ignore");
    if (wanted === "ignore") {
      entries.push({ type: "ignore" });
    } else if (wanted === "pipe" || wanted === "overlapped" || (typeof wanted === "number" && wanted < 0)) {
      entries.push({ type: wanted === "overlapped" ? "overlapped" : "pipe", ...(sync ? {} : { handle: new Pipe() }) });
    } else if (wanted === "ipc") {
      if (sync) throw nodeError(Error, "ERR_IPC_SYNC_FORK", "IPC cannot be used with synchronous forks");
      if (ipc) throw nodeError(Error, "ERR_IPC_ONE_PIPE", "Child process can have only one IPC pipe");
      ipc = new Pipe();
      ipcFd = i;
      entries.push({ type: "pipe", handle: ipc, ipc: true });
    } else if (wanted === "inherit") {
      entries.push({ type: "inherit", fd: i });
    } else if (typeof wanted === "number" || typeof wanted.fd === "number") {
      entries.push({ type: "fd", fd: typeof wanted === "number" ? wanted : wanted.fd });
    } else if (isSocket(wanted) || isSocket(wanted.handle)) {
      entries.push({ type: "wrap", stream: isSocket(wanted) ? wanted : wanted.handle });
    } else if (ArrayBuffer.isView(wanted) || typeof wanted === "string") {
      if (!sync) {
        throw nodeError(
          TypeError,
          "ERR_INVALID_SYNC_FORK_INPUT",
          `Asynchronous forks do not support Buffer, TypedArray, DataView or string input: ${inspect(wanted)}`,
        );
      }
      entries.push({ type: "pipe", input: wanted as Uint8Array | string });
    } else {
      throw invalidArgValue("stdio", wanted);
    }
  }
  return { stdio: entries, ipc, ipcFd };
}

// The process

// before the engine replaces it: one that the process doesn't wait for
const startTimer = globalThis.setTimeout.bind(globalThis);

/** The errors that come as an event. Others are thrown. */
const RUNTIME_ERRORS = new Set(["EACCES", "EAGAIN", "EMFILE", "ENFILE", "ENOENT"]);

/** The process itself. */
class Process {
  pid: number | undefined;
  onexit!: (error: string | Error | null, code: number, signal: string | null) => void;
  channel: IpcReceiver | null = null;
  private running: RunningProcess | null = null;
  // (the process waits for the child as long as this is open)
  private handle: Handle | null = null;

  /** Gives the name of the error that kept it from starting. */
  spawn(options: ProcessOptions): string | null {
    if (!host) throw new Error("[Nodepod] child processes require a shell. Call initShellExec() first.");
    const started = host.start(options, {
      message: (message) => this.channel?.receive(message),
      disconnect: () => this.channel?.end(),
      exit: (code, signal) => this.finish(null, code, signal),
      error: (error) => this.finish(error, 0, null),
    });
    if (typeof started === "string") return started;
    this.running = started;
    this.pid = started.pid;
    this.handle = getRegistry().register("ChildProcess");
    return null;
  }

  private finish(error: string | Error | null, code: number, signal: string | null): void {
    if (!this.running) return;
    this.running = null;
    this.channel?.end();
    this.onexit(error, code, signal);
  }

  kill(signal: string | 0): string | null {
    return this.running?.kill(signal) ? null : "ESRCH";
  }
  send(message: unknown): void {
    this.running?.send?.(message);
  }
  disconnect(): void {
    this.running?.disconnect?.();
  }
  ref(): void {
    this.handle?.ref();
  }
  unref(): void {
    this.handle?.unref();
  }
  hasRef(): boolean {
    return !!this.handle?.refed;
  }
  /** (The process stays until the events of its child have happened.) */
  close(): void {
    const { handle } = this;
    this.handle = null;
    if (handle) startTimer(() => handle.close(), 0);
  }
}

export interface ChildProcess extends EventEmitter {
  pid?: number;
  connected: boolean;
  killed: boolean;
  exitCode: number | null;
  signalCode: string | null;
  spawnargs: string[];
  spawnfile: string | null;
  stdin: TcpSocket | null;
  stdout: TcpSocket | null;
  stderr: TcpSocket | null;
  stdio: Array<TcpSocket | null>;
  channel?: any;
  spawn(options: any): string | null;
  kill(signal?: string | number): boolean;
  ref(): void;
  unref(): void;
  disconnect(): void;
  send(message: unknown, ...rest: any[]): boolean;
}

interface ChildProcessConstructor {
  new (): ChildProcess;
  (this: any): void;
  prototype: any;
}

// the children that still run, by pid
const running = new Map<number, ChildProcess>();
export const findChild = (pid: number): ChildProcess | undefined => running.get(pid);

export const ChildProcess = function ChildProcess(this: any) {
  EventEmitter.call(this);
  this._closesNeeded = 1;
  this._closesGot = 0;
  this.connected = false;
  this.signalCode = null;
  this.exitCode = null;
  this.killed = false;
  this.spawnfile = null;
  const handle = (this._handle = new Process());
  handle.onexit = (error, code, signal) => {
    running.delete(this.pid);
    const failure = typeof error === "string" ? describeFailure(this, error) : error;
    if (signal) this.signalCode = signal;
    else this.exitCode = failure ? ((failure as SystemError).errno ?? -1) : code;
    if (this.stdin) this.stdin.destroy();
    // (all output has come before)
    for (const stream of this._pipes ?? []) stream.end();
    this._handle.close();
    this._handle = null;
    if (failure) this.emit("error", failure);
    else this.emit("exit", this.exitCode, this.signalCode);
    // A stream that nobody has touched is read to its end, so that 'close'
    // comes. Someone who starts reading on 'exit' still gets everything.
    nextTick(() => flushStdio(this));
    maybeClose(this);
  };
} as unknown as ChildProcessConstructor;
withName("ChildProcess", ChildProcess);
Object.setPrototypeOf(ChildProcess.prototype, EventEmitter.prototype);
Object.setPrototypeOf(ChildProcess, EventEmitter);

function describeFailure(child: ChildProcess, code: string): SystemError {
  const error = makeCallError(code, child.spawnfile ? `spawn ${child.spawnfile}` : "spawn");
  if (child.spawnfile) error.path = child.spawnfile;
  return Object.assign(error, { spawnargs: child.spawnargs.slice(1) });
}

function flushStdio(child: ChildProcess): void {
  for (const stream of child.stdio ?? []) {
    if (stream && stream.readable && !(stream as any)[kIsUsedAsStdio]) stream.resume();
  }
}

function maybeClose(child: any): void {
  if (++child._closesGot === child._closesNeeded) child.emit("close", child.exitCode, child.signalCode);
}

ChildProcess.prototype.spawn = function spawn(this: any, options: any): string | null {
  requireObject(options, "options");
  const { stdio, ipc, ipcFd } = getValidStdio((options as any).stdio || "pipe", false);
  (options as any).stdio = stdio;
  const { serialization = "json", envPairs } = options as any;
  if (serialization !== "json" && serialization !== "advanced") {
    throw invalidArgValue("options.serialization", serialization, "must be one of: undefined, 'json', 'advanced'");
  }
  if (envPairs !== undefined && ipc && !Array.isArray(envPairs)) {
    throw invalidArgType("options.envPairs", "an instance of Array", envPairs);
  }
  const { file, args } = options as any;
  requireString(file, "options.file");
  this.spawnfile = file;
  if (args === undefined) this.spawnargs = [];
  else if (Array.isArray(args)) this.spawnargs = args;
  else throw invalidArgType("options.args", "an instance of Array", args);

  const error = this._handle.spawn({
    __proto__: null,
    ...(options as object),
    args: this.spawnargs,
    env: fromPairs(envPairs),
    serialization: ipc && serialization,
  } as unknown as ProcessOptions);
  if (error && !RUNTIME_ERRORS.has(error)) {
    this._handle.close();
    this._handle = null;
    throw makeCallError(error, "spawn");
  }
  if (error) nextTick(() => this._handle.onexit(error, 0, null));
  else nextTick(() => this.emit("spawn"));
  // (without descriptors there are no streams either)
  if (error === "EMFILE" || error === "ENFILE") return error;

  this.pid = this._handle.pid;
  if (!error) running.set(this.pid, this);

  this._pipes = [];
  for (let i = 0; i < stdio.length; i++) {
    const entry = stdio[i];
    if (entry.ipc) {
      this._closesNeeded++;
    } else if (entry.type === "wrap") {
      // (the child reads it now)
      entry.stream[kIsUsedAsStdio] = true;
    } else if (entry.handle) {
      entry.socket = entry.handle.connect(i > 0);
      if (i > 0) {
        this._pipes.push(entry.handle);
        this._closesNeeded++;
        entry.socket.on("close", () => maybeClose(this));
      }
    }
  }
  this.stdin = stdio[0].socket ?? null;
  this.stdout = stdio[1].socket ?? null;
  this.stderr = stdio[2].socket ?? null;
  this.stdio = stdio.map(({ socket }) => socket ?? null);

  if (ipc) {
    const handle: Process = this._handle;
    handle.channel = setupChannel(
      this,
      {
        fd: ipcFd!,
        send: (message) => handle.send(message),
        close: () => {
          handle.disconnect();
          maybeClose(this);
        },
        // (the child itself is what this process waits for)
        ref() {},
        unref() {},
      },
      serialization,
    );
  }
  return error;
};

function fromPairs(pairs: string[] | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const end = pair.indexOf("=", 1);
    env[pair.slice(0, end)] = pair.slice(end + 1);
  }
  return env;
}

ChildProcess.prototype.kill = function kill(this: any, signal?: string | number): boolean {
  const name = signal === 0 ? 0 : requireSignalName(signal === undefined ? "SIGTERM" : signal);
  if (this._handle && this._handle.kill(name) === null) {
    this.killed = true;
    return true;
  }
  return false;
};

ChildProcess.prototype[disposeSymbol] = function (this: any): void {
  if (!this.killed) this.kill();
};

ChildProcess.prototype.ref = function ref(this: any): void {
  if (this._handle) this._handle.ref();
};

ChildProcess.prototype.unref = function unref(this: any): void {
  if (this._handle) this._handle.unref();
};

// Waiting for a process

export interface SyncResult extends Omit<SyncOutcome, "error" | "output"> {
  error?: SystemError;
  output: Array<Buffer | string | null> | null;
  stdout?: Buffer | string | null;
  stderr?: Buffer | string | null;
}

export function runSync(options: ProcessOptions & { encoding?: string }): SyncResult {
  if (!host) throw new Error("[Nodepod] child processes require a shell. Call initShellExec() first.");
  const outcome = host.runSync(options);
  const { encoding } = options;
  const output = outcome.output?.map((data) => {
    if (!data) return null;
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return encoding && encoding !== "buffer" ? buffer.toString(encoding as BufferEncoding) : buffer;
  }) ?? null;
  const result = {} as SyncResult;
  if (outcome.error) {
    result.error = Object.assign(makeCallError(outcome.error, `spawnSync ${options.file}`), {
      path: options.file,
      spawnargs: options.args.slice(1),
    });
  }
  const { status, signal, pid } = outcome;
  return Object.assign(result, { status, signal, output, pid, stdout: output?.[1], stderr: output?.[2] });
}
