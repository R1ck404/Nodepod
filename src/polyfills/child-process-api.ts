// The functions of child_process: what they accept, and what they make of it.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import {
  invalidArgType,
  invalidArgValue,
  nodeError,
  outOfRange,
  requireBoolean,
  requireFunction,
  requireObject,
  requireSignal,
  requireString,
} from "../helpers/argument-errors.js";
import {
  ChildProcess,
  getValidStdio,
  runSync,
  stdioStringToArray,
  type ProcessOptions,
  type SyncResult,
} from "../helpers/child-process.js";
import { withName } from "../helpers/class-names.js";
import { disposeSymbol } from "../helpers/dispose-symbols.js";
import { fileURLToPath } from "../helpers/file-url.js";
import { nextTick } from "../helpers/next-tick.js";
import { requireSignalName } from "../helpers/signals.js";
import { abortError } from "../helpers/stream-checks.js";
import { Buffer } from "./buffer.js";
import { addAbortListener } from "./events.js";

type Options = Record<string, any>;
type Callback = (error: any, stdout: string | Buffer, stderr: string | Buffer) => void;

const MAX_BUFFER = 1024 * 1024;

// Arguments

const hasNull = (value: unknown): boolean => typeof value === "string" && value.includes("\0");

function requireNoNull(value: unknown, name: string): void {
  if (hasNull(value)) throw invalidArgValue(name, value, "must be a string without null bytes");
}

const requireNoNulls = (values: unknown[], name: string): void =>
  values.forEach((value, i) => requireNoNull(value, `${name}[${i}]`));

/** A path, as `fs` takes them. */
function toPath(path: any, name: string): string {
  let text: string;
  if (typeof path === "string") text = path;
  else if (path instanceof Uint8Array) text = Buffer.from(path).toString();
  else if (path?.href && path.protocol) text = fileURLToPath(path);
  else throw invalidArgType(name, "of type string or an instance of Buffer or URL", path);
  if (hasNull(text)) throw invalidArgValue(name, path, "must be a string, Uint8Array, or URL without null bytes");
  return text;
}

function requireTimeout(timeout: unknown): void {
  if (timeout != null && !(Number.isInteger(timeout) && (timeout as number) >= 0)) {
    throw outOfRange("timeout", "an unsigned integer", timeout);
  }
}

function requireMaxBuffer(size: unknown): void {
  if (size != null && !(typeof size === "number" && size >= 0)) {
    throw outOfRange("options.maxBuffer", "a positive number", size);
  }
}

function toKillSignal(signal: unknown): string | undefined {
  if (signal == null) return undefined;
  if (typeof signal !== "string" && typeof signal !== "number") {
    throw invalidArgType("options.killSignal", "one of type string or number", signal);
  }
  return requireSignalName(signal);
}

const isInt32 = (value: unknown): boolean => value === ((value as number) | 0);

function normalizeExecArgs(command: string, options?: any, callback?: any) {
  requireString(command, "command");
  requireNoNull(command, "command");
  if (typeof options === "function") {
    callback = options;
    options = undefined;
  }
  options = { __proto__: null, ...options };
  options.shell = typeof options.shell === "string" ? options.shell : true;
  return { file: command, options: options as Options, callback: callback as Callback | undefined };
}

function normalizeExecFileArgs(file: string, args?: any, options?: any, callback?: any) {
  if (Array.isArray(args)) {
    args = args.slice();
  } else if (args != null && typeof args === "object") {
    callback = options;
    options = args;
    args = null;
  } else if (typeof args === "function") {
    callback = args;
    options = null;
    args = null;
  }
  args ??= [];
  if (typeof options === "function") callback = options;
  else if (options != null) requireObject(options, "options");
  options ??= { __proto__: null };
  if (callback != null) requireFunction(callback, "callback");
  if (options.argv0 != null) {
    requireString(options.argv0, "options.argv0");
    requireNoNull(options.argv0, "options.argv0");
  }
  return { file, args: args as string[], options: options as Options, callback: callback as Callback | undefined };
}

function normalizeSpawnArguments(file: string, args?: any, options?: any): Options {
  requireString(file, "file");
  requireNoNull(file, "file");
  if (file.length === 0) throw invalidArgValue("file", file, "cannot be empty");

  if (Array.isArray(args)) {
    args = args.slice();
  } else if (args == null) {
    args = [];
  } else if (typeof args !== "object") {
    throw invalidArgType("args", "of type object", args);
  } else {
    options = args;
    args = [];
  }
  requireNoNulls(args, "args");

  if (options !== undefined) requireObject(options, "options");
  // (without what a program may have added to Object.prototype)
  options = { __proto__: null, ...options };
  let { cwd } = options;
  if (cwd != null) cwd = toPath(cwd, "options.cwd");
  if (options.detached != null) requireBoolean(options.detached, "options.detached");
  for (const name of ["uid", "gid"]) {
    if (options[name] != null && !isInt32(options[name])) throw invalidArgType(`options.${name}`, "int32", options[name]);
  }
  if (options.shell != null && typeof options.shell !== "boolean" && typeof options.shell !== "string") {
    throw invalidArgType("options.shell", "one of type boolean or string", options.shell);
  }
  if (options.argv0 != null) {
    requireString(options.argv0, "options.argv0");
    requireNoNull(options.argv0, "options.argv0");
  }
  for (const name of ["windowsHide", "windowsVerbatimArguments"]) {
    if (options[name] != null) requireBoolean(options[name], `options.${name}`);
  }

  if (options.shell) {
    requireNoNull(options.shell, "options.shell");
    const command = args.length > 0 ? `${file} ${args.join(" ")}` : file;
    file = typeof options.shell === "string" ? options.shell : "/bin/sh";
    args = ["-c", command];
  }
  args.unshift(typeof options.argv0 === "string" ? options.argv0 : file);

  const env = options.env || { ...globalThis.process.env };
  const envPairs: string[] = [];
  // (what it inherits counts too, as in Node)
  for (const key in env) {
    const value = env[key];
    if (value === undefined) continue;
    requireNoNull(key, `options.env['${key}']`);
    requireNoNull(value, `options.env['${key}']`);
    envPairs.push(`${key}=${value}`);
  }

  return {
    __proto__: null,
    ...options,
    args,
    cwd,
    detached: !!options.detached,
    envPairs,
    file,
    windowsHide: !!options.windowsHide,
    windowsVerbatimArguments: !!options.windowsVerbatimArguments,
  };
}

// While this process goes on

function abortChildProcess(child: ChildProcess, killSignal: string | undefined, reason: unknown): void {
  try {
    if (child.kill(killSignal)) child.emit("error", abortError(reason));
  } catch (error) {
    child.emit("error", error);
  }
}

function start(file: string, args: any, options: any, isCommandLine: boolean): ChildProcess {
  options = normalizeSpawnArguments(file, args, options);
  requireTimeout(options.timeout);
  requireSignal(options.signal, "options.signal");
  const killSignal = toKillSignal(options.killSignal);
  const child = new ChildProcess();
  if (isCommandLine) options.isCommandLine = true;
  child.spawn(options);

  if (options.timeout > 0) {
    const timer = setTimeout(() => {
      try {
        child.kill(killSignal);
      } catch (error) {
        child.emit("error", error);
      }
    }, options.timeout);
    child.once("exit", () => clearTimeout(timer));
  }

  const signal: AbortSignal | undefined = options.signal;
  if (signal) {
    const onAbort = () => abortChildProcess(child, killSignal, signal.reason);
    if (signal.aborted) {
      nextTick(onAbort);
    } else {
      const listening = addAbortListener(signal, onAbort);
      child.once("exit", () => listening[disposeSymbol]());
    }
  }
  return child;
}

export function spawn(file: string, args?: any, options?: any): ChildProcess {
  return start(file, args, options, false);
}

export function execFile(file: string, args?: any, options?: any, callback?: any): ChildProcess {
  ({ file, args, options, callback } = normalizeExecFileArgs(file, args, options, callback));
  return collect(file, args, options, callback, false);
}

export function exec(command: string, options?: any, callback?: any): ChildProcess {
  const { file, options: given, callback: done } = normalizeExecArgs(command, options, callback);
  // (a program can have put its own function in its place)
  if (childProcess.execFile !== execFile) return childProcess.execFile(file, given, done);
  const { args, options: checked, callback: onDone } = normalizeExecFileArgs(file, given, done);
  return collect(file, args, checked, onDone, true);
}

/** What `exec` and `execFile` do: the output goes to the callback. */
function collect(
  file: string,
  args: string[],
  options: Options,
  callback: Callback | undefined,
  isCommandLine: boolean,
): ChildProcess {
  options = {
    __proto__: null,
    encoding: "utf8",
    timeout: 0,
    maxBuffer: MAX_BUFFER,
    killSignal: "SIGTERM",
    cwd: null,
    env: null,
    shell: false,
    ...options,
  };
  requireTimeout(options.timeout);
  requireMaxBuffer(options.maxBuffer);
  options.killSignal = toKillSignal(options.killSignal);

  const child = start(
    file,
    args,
    {
      cwd: options.cwd,
      env: options.env,
      gid: options.gid,
      shell: options.shell,
      signal: options.signal,
      uid: options.uid,
      windowsHide: !!options.windowsHide,
      windowsVerbatimArguments: !!options.windowsVerbatimArguments,
    },
    isCommandLine,
  );

  const encoding: BufferEncoding | null =
    options.encoding !== "buffer" && Buffer.isEncoding(options.encoding) ? options.encoding : null;
  const outputs = { stdout: [] as any[], stderr: [] as any[] };
  let isKilled = false;
  let hasExited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: any = null;

  const textOf = (name: "stdout" | "stderr"): string | Buffer =>
    encoding || (child[name] as any)?.readableEncoding ? outputs[name].join("") : Buffer.concat(outputs[name]);

  function onExit(code?: number | null, signal?: string | null): void {
    if (hasExited) return;
    hasExited = true;
    clearTimeout(timer);
    if (!callback) return;
    const stdout = textOf("stdout");
    const stderr = textOf("stderr");
    if (!failure && code === 0 && signal === null) {
      callback(null, stdout, stderr);
      return;
    }
    const command = args.length ? `${file} ${args.join(" ")}` : file;
    failure ||= Object.assign(new Error(`Command failed: ${command}\n${stderr}`), {
      code,
      killed: child.killed || isKilled,
      signal,
    });
    failure.cmd = command;
    callback(failure, stdout, stderr);
  }

  function kill(): void {
    child.stdout?.destroy();
    child.stderr?.destroy();
    isKilled = true;
    try {
      child.kill(options.killSignal);
    } catch (error) {
      failure = error;
      onExit();
    }
  }

  if (options.timeout > 0) timer = setTimeout(kill, options.timeout);

  for (const name of ["stdout", "stderr"] as const) {
    const stream = child[name] as any;
    if (!stream) continue;
    if (encoding) stream.setEncoding(encoding);
    let length = 0;
    stream.on("data", (chunk: any) => {
      // (a length in bytes isn't needed then)
      if (options.maxBuffer === Infinity) {
        outputs[name].push(chunk);
        return;
      }
      const size = stream.readableEncoding ? Buffer.byteLength(chunk, stream.readableEncoding) : chunk.length;
      length += size;
      if (length <= options.maxBuffer) {
        outputs[name].push(chunk);
        return;
      }
      outputs[name].push(chunk.slice(0, options.maxBuffer - (length - size)));
      failure = nodeError(RangeError, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", `${name} maxBuffer length exceeded`);
      kill();
    });
  }

  child.addListener("close", onExit);
  child.addListener("error", (error: unknown) => {
    failure = error;
    child.stdout?.destroy();
    child.stderr?.destroy();
    onExit();
  });
  return child;
}

type Collected = Promise<{ stdout: string | Buffer; stderr: string | Buffer }> & { child?: ChildProcess };

/** What util.promisify() makes of `exec` and `execFile`. */
function promisified(name: string, run: (...args: any[]) => ChildProcess): (...args: any[]) => Collected {
  const wrapper = function (...args: any[]): Collected {
    let settle!: { resolve: (value: any) => void; reject: (error: unknown) => void };
    const promise: Collected = new Promise((resolve, reject) => (settle = { resolve, reject }));
    // (wrong arguments give an error at once)
    promise.child = run(...args, (error: any, stdout: string | Buffer, stderr: string | Buffer) => {
      if (error) settle.reject(Object.assign(error, { stdout, stderr }));
      else settle.resolve({ stdout, stderr });
    });
    return promise;
  };
  Object.defineProperty(wrapper, "name", { value: name, configurable: true });
  Object.defineProperty(run, Symbol.for("nodejs.util.promisify.custom"), {
    value: wrapper,
    enumerable: false,
  });
  return wrapper;
}

const execPromise = promisified("exec", exec);
const execFilePromise = promisified("execFile", execFile);

export function fork(modulePath: string, args?: any, options?: any): ChildProcess {
  modulePath = toPath(modulePath, "modulePath");
  if (args == null) {
    args = [];
  } else if (typeof args === "object" && !Array.isArray(args)) {
    options = args;
    args = [];
  } else if (!Array.isArray(args)) {
    throw invalidArgType("args", "an instance of Array", args);
  }
  if (options != null) requireObject(options, "options");
  options = { __proto__: null, ...options, shell: false };
  options.execPath ||= globalThis.process.execPath;
  requireNoNull(options.execPath, "options.execPath");
  const execArgv: string[] = options.execArgv || globalThis.process.execArgv || [];
  requireNoNulls(execArgv, "options.execArgv");

  args = [...execArgv, modulePath, ...args];
  if (typeof options.stdio === "string") {
    options.stdio = stdioStringToArray(options.stdio, "ipc");
  } else if (!Array.isArray(options.stdio)) {
    options.stdio = stdioStringToArray(options.silent ? "pipe" : "inherit", "ipc");
  } else if (!options.stdio.includes("ipc")) {
    throw nodeError(
      Error,
      "ERR_CHILD_PROCESS_IPC_REQUIRED",
      "Forked processes must have an IPC channel, missing value 'ipc' in options.stdio",
    );
  }
  return childProcess.spawn(options.execPath, args, options);
}

// While this process waits

export function spawnSync(file: string, args?: any, options?: any): SyncResult {
  options = { __proto__: null, maxBuffer: MAX_BUFFER, ...normalizeSpawnArguments(file, args, options) };
  requireTimeout(options.timeout);
  requireMaxBuffer(options.maxBuffer);
  options.killSignal = toKillSignal(options.killSignal);
  options.stdio = getValidStdio(options.stdio || "pipe", true).stdio;
  if (options.input) options.stdio[0] = { ...options.stdio[0], input: options.input };
  for (let i = 0; i < options.stdio.length; i++) {
    const { input } = options.stdio[i];
    if (input == null) continue;
    let bytes: Uint8Array;
    if (ArrayBuffer.isView(input)) bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    else if (typeof input === "string") bytes = Buffer.from(input, options.encoding);
    else {
      const expected = "one of type string or an instance of Buffer, TypedArray, or DataView";
      throw invalidArgType(`options.stdio[${i}]`, expected, input);
    }
    options.stdio[i] = { ...options.stdio[i], input: bytes };
  }
  const env = options.env || globalThis.process.env;
  options.env = definedValues(env);
  return runSync(options);
}

function definedValues(env: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key in env) if (env[key] !== undefined) result[key] = `${env[key]}`;
  return result;
}

function checkSyncResult(result: SyncResult, command: string): void {
  if (result.error) throw Object.assign(result.error, result);
  if (result.status === 0) return;
  let message = `Command failed: ${command}`;
  if (result.stderr?.length) message += `\n${result.stderr.toString()}`;
  throw Object.assign(new Error(message), result);
}

export function execFileSync(file: string, args?: any, options?: any): string | Buffer {
  ({ file, args, options } = normalizeExecFileArgs(file, args, options));
  const inheritsStderr = !options.stdio;
  const result = spawnSync(file, args, options);
  if (inheritsStderr && result.stderr) globalThis.process.stderr.write(result.stderr);
  checkSyncResult(result, [options.argv0 || file, ...args].join(" "));
  return result.stdout as string | Buffer;
}

export function execSync(command: string, options?: any): string | Buffer {
  const { file, options: given } = normalizeExecArgs(command, options);
  const inheritsStderr = !given.stdio;
  const result = spawnSync(file, given);
  if (inheritsStderr && result.stderr) globalThis.process.stderr.write(result.stderr);
  checkSyncResult(result, command);
  return result.stdout as string | Buffer;
}

/** child_process/promises, which Node doesn't have. */
export const promises = {
  exec: execPromise,
  execFile: execFilePromise,
  /** A child that is a promise as well: of its output. */
  spawn(
    command: string,
    args?: string[] | Options,
    options?: Options,
  ): Promise<{ stdout: string; stderr: string }> & ChildProcess {
    const child = spawn(command, args, options);
    const settled = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const output = { stdout: "", stderr: "" };
      for (const name of ["stdout", "stderr"] as const) {
        child[name]?.on("data", (chunk: unknown) => {
          output[name] += String(chunk);
        });
      }
      child.once("error", reject);
      child.once("close", (code: number | null, signal: string | null) => {
        if (code === 0) resolve(output);
        else reject(Object.assign(new Error(`Command failed: ${command}`), { code, signal, ...output }));
      });
    });
    return Object.assign(child, {
      then: settled.then.bind(settled),
      catch: settled.catch.bind(settled),
      finally: settled.finally.bind(settled),
    }) as Promise<{ stdout: string; stderr: string }> & ChildProcess;
  },
};

/** What programs get from `require("child_process")`. They can replace these. */
const childProcess: Record<string, any> = { ChildProcess, exec, execFile, execFileSync, execSync, fork, spawn, spawnSync };
for (const [name, value] of Object.entries(childProcess)) withName(name, value);
Object.defineProperty(childProcess, "promises", { value: promises, writable: true, configurable: true });

export { ChildProcess };
export default childProcess;
