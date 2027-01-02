// Process polyfill -- buildProcessEnv() constructs a full process object

import { EventEmitter, EventHandler } from "./events.js";
import {
  VERSIONS,
  NODE_SUB_VERSIONS,
  MOCK_OS,
  MOCK_IDS,
  MOCK_PROCESS,
  MOCK_MEMORY,
  DEFAULT_ENV,
} from "../constants/config.js";
import {
  getRegistry,
  isExitSentinel,
  ProcessExitSentinel,
} from "./../helpers/event-loop.js";
import { createFinalization, type Finalization } from "../helpers/finalization.js";
import { createWarnings } from "../helpers/process-warnings.js";
import { createInputStream, createOutputStream, type ReadStream, type WriteStream } from "../helpers/terminal-streams.js";
import { CRYPTO_CONSTANTS, FS_CONSTANTS } from "../constants/system.js";
import { invalidArgType, nodeError } from "../helpers/argument-errors.js";
import { signalName, signalNumber } from "../helpers/signals.js";
import { makeCallError } from "../helpers/system-error.js";
import { getSystemErrorName } from "./util.js";
import { constants as osConstants } from "./os.js";

// capture before engine wrapper overrides globalThis.console
const _nativeConsole = console;

export interface ProcessEnvVars {
  [key: string]: string | undefined;
}

export interface ProcessObject {
  env: ProcessEnvVars;
  cwd: () => string;
  chdir: (dir: string) => void;
  _chdirHook?: (dir: string) => void;
  platform: string;
  version: string;
  versions: Record<keyof typeof NODE_SUB_VERSIONS, string>;
  argv: string[];
  argv0: string;
  execPath: string;
  execArgv: string[];
  pid: number;
  ppid: number;
  /**
   * undefined by default. user code can set this to seed an exit code for
   * process.exit() (no arg) or natural drain. process.exit(N) overrides
   * and writes N back here.
   */
  exitCode?: number;
  exit: (code?: number) => never;
  nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => void;
  stdout: WriteStream;
  stderr: WriteStream;
  stdin: ReadStream;
  arch: string;
  title: string;
  hrtime: {
    (prev?: [number, number]): [number, number];
    bigint: () => bigint;
  };
  memoryUsage: () => {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  };
  uptime: () => number;
  cpuUsage: () => { user: number; system: number };
  resourceUsage: () => {
    userCPUTime: number; systemCPUTime: number;
    maxRSS: number; sharedMemorySize: number;
    unsharedDataSize: number; unsharedStackSize: number;
    minorPageFault: number; majorPageFault: number;
    swappedOut: number; fsRead: number; fsWrite: number;
    ipcSent: number; ipcReceived: number;
    signalsCount: number; voluntaryContextSwitches: number;
    involuntaryContextSwitches: number;
  };
  abort: () => never;
  kill: (pid: number, signal?: string | number) => boolean;
  /** Gives the (negative) number of an error, or 0. */
  _kill: (pid: number, signal: number) => number;
  /** What a signal does that this process sends itself. */
  _signalHook?: (signal: string) => void;
  umask: (mask?: number) => number;
  getuid: () => number;
  geteuid: () => number;
  getgid: () => number;
  getegid: () => number;
  getgroups: () => number[];
  config: {
    variables: Record<string, unknown>;
    target_defaults: Record<string, unknown>;
  };
  release: { name: string; sourceUrl: string; headersUrl: string };
  features: {
    inspector: boolean;
    debug: boolean;
    uv: boolean;
    ipv6: boolean;
    tls_alpn: boolean;
    tls_sni: boolean;
    tls_ocsp: boolean;
    tls: boolean;
  };
  debugPort: number;
  allowedNodeEnvironmentFlags: Set<string>;
  on: (evt: string, fn: EventHandler) => ProcessObject;
  once: (evt: string, fn: EventHandler) => ProcessObject;
  off: (evt: string, fn: EventHandler) => ProcessObject;
  emit: (evt: string, ...args: unknown[]) => boolean;
  addListener: (evt: string, fn: EventHandler) => ProcessObject;
  removeListener: (evt: string, fn: EventHandler) => ProcessObject;
  removeAllListeners: (evt?: string) => ProcessObject;
  listeners: (evt: string) => EventHandler[];
  listenerCount: (evt: string) => number;
  prependListener: (evt: string, fn: EventHandler) => ProcessObject;
  prependOnceListener: (evt: string, fn: EventHandler) => ProcessObject;
  eventNames: () => string[];
  setMaxListeners: (n: number) => ProcessObject;
  getMaxListeners: () => number;
  send?: (msg: unknown, cb?: (err: Error | null) => void) => boolean;
  disconnect?: () => void;
  connected?: boolean;
  _debugCwdCalls?: number;
  mainModule?: unknown;
  channel?: unknown;
  noDeprecation?: boolean;
  throwDeprecation?: boolean;
  traceDeprecation?: boolean;
  traceProcessWarnings?: boolean;
  report?: Record<string, unknown>;
  binding?: (name: string) => Record<string, unknown>;
  _linkedBinding?: (name: string) => Record<string, unknown>;
  dlopen?: (module: unknown, filename: string, flags?: number) => void;
  reallyExit?: (code?: number) => void;
  _getActiveRequests?: () => unknown[];
  _getActiveHandles?: () => unknown[];
  getActiveResourcesInfo?: () => string[];
  emitWarning?: ReturnType<typeof createWarnings>["emitWarning"];
  hasUncaughtExceptionCaptureCallback?: () => boolean;
  setUncaughtExceptionCaptureCallback?: (
    fn: ((err: Error) => void) | null,
  ) => void;
  sourceMapsEnabled?: boolean;
  setSourceMapsEnabled?: (val: boolean) => void;
  constrainedMemory?: () => number;
  availableMemory?: () => number;
  ref?: (value: unknown) => void;
  unref?: (value: unknown) => void;
  openStdin?: () => ReadStream;
  finalization?: Finalization;
  // (made by the engine, which has the files and the modules)
  loadEnvFile?: (path?: string | Uint8Array | URL) => void;
  getBuiltinModule?: (id: string) => unknown;
}

// batched size update with a single 'resize' event. used by the worker when
// a resize message arrives from main, and by any code that wants to push a
// new size to a TUI without firing two events.
export function setStreamDimensions(
  stream: { _setSize?: (c: number, r: number) => boolean } | null | undefined,
  cols: number,
  rows: number,
): boolean {
  if (!stream || typeof stream._setSize !== "function") return false;
  return stream._setSize(cols, rows);
}

// process.kill(pid) for a pid other than our own. child_process registers a
// router for the children it spawned; it returns null for a pid it doesn't
// know, which process.kill reports as ESRCH like Node.
type KillRouter = (pid: number, signal: string | 0) => boolean | null;
let _killRouter: KillRouter | null = null;
export function setProcessKillRouter(router: KillRouter | null): void {
  _killRouter = router;
}

const ESRCH = -3;
const EINVAL = -22;

// what programs find in process.env unless someone else has decided that
const USUAL_ENV: ProcessEnvVars = {
  NODE_ENV: DEFAULT_ENV.NODE_ENV,
  PATH: DEFAULT_ENV.PATH,
  HOME: DEFAULT_ENV.HOME,
  SHELL: DEFAULT_ENV.SHELL,
  TERM: DEFAULT_ENV.TERM,
  COLORTERM: DEFAULT_ENV.COLORTERM,
  npm_config_user_agent: DEFAULT_ENV.npm_config_user_agent,
  npm_execpath: DEFAULT_ENV.npm_execpath,
  npm_node_execpath: DEFAULT_ENV.npm_node_execpath,
  NEXT_TELEMETRY_DISABLED: "1",
  DO_NOT_TRACK: "1",
};

// what makes native packages work here
const RUNTIME_ENV: ProcessEnvVars = {
  REQUIRES_WASM: DEFAULT_ENV.REQUIRES_WASM,
  NAPI_RS_FORCE_WASM: "1",
  // Keep napi-rs async WASM work serialized in the browser runtime. The
  // generated WASI loaders share memory across delegated workers, so their
  // callbacks must not overtake one another through the tab broker.
  NAPI_RS_ASYNC_WORK_POOL_SIZE: "1",
  UV_THREADPOOL_SIZE: "1",
};

/** An object can have its own way to be (un)refed, under a symbol. */
function callRefMethod(value: any, name: "ref" | "unref"): void {
  const method = value?.[Symbol.for(`nodejs.${name}`)] || value?.[name];
  if (typeof method === "function") method.call(value);
}

export function buildProcessEnv(config?: {
  cwd?: string;
  env?: ProcessEnvVars;
  /** `env` is all there is: nothing usual is added. */
  hasWholeEnv?: boolean;
  onExit?: (code: number) => void;
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
  pid?: number;
  ppid?: number;
}): ProcessObject {
  let workingDir = config?.cwd || "/";
  let currentUmask = 0o022;
  const bootTime = Date.now();
  const bus = new EventEmitter();

  const envVars: ProcessEnvVars = { ...(config?.hasWholeEnv ? {} : USUAL_ENV), ...RUNTIME_ENV, ...config?.env };

  const stdoutStream = createOutputStream(1, config?.onStdout ?? ((text) => _nativeConsole.log(text)));
  const stderrStream = createOutputStream(2, config?.onStderr ?? ((text) => _nativeConsole.error(text)));
  const stdinStream = createInputStream();

  const hrtimeFn = function hrtime(prev?: [number, number]): [number, number] {
    const now = performance.now();
    const secs = Math.floor(now / 1000);
    const nanos = Math.floor((now % 1000) * 1e6);
    if (prev) {
      let ds = secs - prev[0];
      let dn = nanos - prev[1];
      if (dn < 0) {
        dn += 1e9;
        ds -= 1;
      }
      return [ds, dn];
    }
    return [secs, nanos];
  };
  hrtimeFn.bigint = (): bigint => BigInt(Math.floor(performance.now() * 1e6));

  const proc: ProcessObject = {
    env: envVars,

    cwd() {
      return workingDir;
    },

    chdir(dir: string) {
      if (!dir.startsWith("/")) {
        dir = workingDir + "/" + dir;
      }
      workingDir = dir;
      if (proc._chdirHook) proc._chdirHook(dir);
    },

    platform: MOCK_OS.PLATFORM,
    arch: MOCK_OS.ARCH,
    title: MOCK_PROCESS.TITLE,
    version: VERSIONS.NODE,
    versions: { ...NODE_SUB_VERSIONS },

    argv: ["node", "/index.js"],
    argv0: "node",
    execPath: MOCK_PROCESS.EXEC_PATH,
    execArgv: [],

    pid: config?.pid ?? MOCK_PROCESS.PID,
    ppid: config?.ppid ?? MOCK_PROCESS.PPID,

    // process.exit() with no argument uses process.exitCode, process.exit(N)
    // overrides exitCode and uses N. matches node.
    exit(code?: number) {
      const resolved =
        typeof code === "number"
          ? code
          : typeof proc.exitCode === "number"
            ? proc.exitCode
            : 0;
      proc.exitCode = resolved;
      bus.emit("exit", resolved);
      if (config?.onExit) config.onExit(resolved);
      throw new ProcessExitSentinel(resolved);
    },

    // Node drains the entire nextTick queue before the promise microtask
    // queue (including nextTicks queued during the drain), so chained
    // nextTick callbacks run before already-queued promise callbacks.
    // A raw queueMicrotask would interleave them FIFO instead.
    // A throwing callback goes to 'uncaughtException' listeners and the
    // drain continues, like node. Without a listener the error is rethrown
    // as uncaught (node dies there); anything left runs on a later pump in
    // case the process survives it. process.exit() ends the drain.
    nextTick: (() => {
      // callbacks and their arguments side by side (undefined: none), no
      // closure per tick
      const pending: Array<(...args: unknown[]) => void> = [];
      const pendingArgs: Array<unknown[] | undefined> = [];
      let pumpScheduled = false;
      const drain = () => {
        pumpScheduled = false;
        let i = 0;
        try {
          while (i < pending.length) {
            const fn = pending[i];
            const args = pendingArgs[i];
            i++;
            try {
              if (args === undefined) fn();
              else fn(...args);
            } catch (e) {
              // process.exit() already ran; the sentinel only unwinds.
              // Drop the rest of the queue, as timers do.
              if (isExitSentinel(e)) {
                i = pending.length;
                return;
              }
              if (bus.listenerCount("uncaughtException") > 0) {
                bus.emit("uncaughtException", e, "uncaughtException");
                continue;
              }
              throw e;
            }
          }
        } finally {
          pending.splice(0, i);
          pendingArgs.splice(0, i);
          if (pending.length > 0 && !pumpScheduled) {
            pumpScheduled = true;
            queueMicrotask(drain);
          }
        }
      };
      return (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
        pending.push(fn);
        pendingArgs.push(args.length === 0 ? undefined : args);
        if (!pumpScheduled) {
          pumpScheduled = true;
          queueMicrotask(drain);
        }
      };
    })(),

    stdout: stdoutStream,
    stderr: stderrStream,
    stdin: stdinStream,

    hrtime: hrtimeFn as ProcessObject["hrtime"],

    memoryUsage: Object.assign(
      function memoryUsage() {
        return {
          rss: MOCK_MEMORY.RSS,
          heapTotal: MOCK_MEMORY.HEAP_TOTAL,
          heapUsed: MOCK_MEMORY.HEAP_USED,
          external: MOCK_MEMORY.EXTERNAL,
          arrayBuffers: 0,
        };
      },
      { rss: () => MOCK_MEMORY.RSS },
    ),

    uptime() {
      return (Date.now() - bootTime) / 1000;
    },

    cpuUsage() {
      return { user: 0, system: 0 };
    },

    resourceUsage() {
      return {
        userCPUTime: 0, systemCPUTime: 0,
        maxRSS: MOCK_MEMORY.RSS / 1024,
        sharedMemorySize: 0, unsharedDataSize: 0, unsharedStackSize: 0,
        minorPageFault: 0, majorPageFault: 0,
        swappedOut: 0, fsRead: 0, fsWrite: 0,
        ipcSent: 0, ipcReceived: 0,
        signalsCount: 0, voluntaryContextSwitches: 0, involuntaryContextSwitches: 0,
      };
    },

    abort() {
      proc._signalHook?.("SIGABRT");
      throw new Error("process.abort() called");
    },

    kill(pid: number, signal?: string | number) {
      // (as in Node: "12" is fine, 1.5 isn't)
      if (pid != (pid | 0)) throw invalidArgType("pid", "of type number", pid);
      let number = signal as number;
      if (signal !== ((signal as number) | 0)) {
        number = signalNumber(String(signal || "SIGTERM"));
        if (!number) throw nodeError(TypeError, "ERR_UNKNOWN_SIGNAL", `Unknown signal: ${String(signal)}`);
      }
      const error = proc._kill(pid, number);
      if (error) throw makeCallError(getSystemErrorName(error), "kill");
      return true;
    },

    _kill(pid: number, signal: number) {
      // 0 only asks whether the process exists
      const name = signal === 0 ? 0 : signalName(signal);
      if (name === null) return EINVAL;
      const target = Number(pid);
      const self = Number(proc.pid);
      if (target === self || target === 0 || target === -self) {
        if (name && proc._signalHook) proc._signalHook(name);
        else if (name) bus.emit(name, name, signal);
        return 0;
      }
      return _killRouter?.(target, name) ? 0 : ESRCH;
    },

    umask(mask?: number) {
      const old = currentUmask;
      if (mask !== undefined) currentUmask = mask;
      return old;
    },

    // the user that os.userInfo() reports and files belong to. `which` (zx,
    // npm) checks exec bits against these and finds nothing without them
    getuid: () => MOCK_IDS.UID,
    geteuid: () => MOCK_IDS.UID,
    getgid: () => MOCK_IDS.GID,
    getegid: () => MOCK_IDS.GID,
    getgroups: () => [MOCK_IDS.GID],

    config: { variables: {}, target_defaults: {} },
    release: { name: "node", sourceUrl: "", headersUrl: "" },
    features: {
      inspector: false,
      debug: false,
      uv: true,
      ipv6: true,
      tls_alpn: true,
      tls_sni: true,
      tls_ocsp: true,
      tls: true,
    },
    debugPort: 9229,
    allowedNodeEnvironmentFlags: new Set<string>(),
    mainModule: undefined as any,
    channel: undefined,
    noDeprecation: false,
    throwDeprecation: false,
    traceDeprecation: false,
    traceProcessWarnings: false,
    report: {
      directory: "",
      filename: "",
      getReport: () => ({}),
      reportOnFatalError: false,
      reportOnSignal: false,
      reportOnUncaughtException: false,
      signal: "SIGUSR2",
      writeReport: () => "",
    },
    binding(name: string): Record<string, unknown> {
      if (name === "natives") return {};
      if (name === "config") return { exposeInternals: false };
      if (name === "constants")
        return { os: osConstants, fs: FS_CONSTANTS, crypto: CRYPTO_CONSTANTS, zlib: {} };
      if (name === "util") return {};
      if (name === "fs") return {};
      if (name === "buffer") return {};
      if (name === "stream_wrap") return {};
      if (name === "tcp_wrap") return {};
      if (name === "pipe_wrap") return {};
      // throw for unknown bindings so callers fall back gracefully
      throw new Error(`No such module: ${name}`);
    },
    _linkedBinding(_name: string): Record<string, unknown> {
      return {};
    },
    dlopen(_module: unknown, _filename: string, _flags?: number): void {
      throw new Error("process.dlopen is not supported in browser environment");
    },
    reallyExit(_code?: number): void {},
    // libuv splits handles (long-lived: timers, sockets, servers) from
    // requests (short-lived: fs ops, fetches, imports). we map our
    // HandleType enum onto that split for introspection parity.
    _getActiveRequests(): unknown[] {
      const reqTypes = new Set<string>([
        "FSReqCallback", "FetchRequest", "DynamicImport", "WASMWork",
      ]);
      return getRegistry()
        .list()
        .filter((h) => h.refed && reqTypes.has(h.type))
        .map((h) => ({ type: h.type }));
    },
    _getActiveHandles(): unknown[] {
      const reqTypes = new Set<string>([
        "FSReqCallback", "FetchRequest", "DynamicImport", "WASMWork",
      ]);
      return getRegistry()
        .list()
        .filter((h) => h.refed && !reqTypes.has(h.type))
        .map((h) => ({ type: h.type }));
    },
    // node 17.3+: plain string[] of active resource types.
    // see lib/internal/process/per_thread.js.
    getActiveResourcesInfo(): string[] {
      return getRegistry()
        .list()
        .filter((h) => h.refed)
        .map((h) => h.type);
    },
    hasUncaughtExceptionCaptureCallback(): boolean {
      return false;
    },
    setUncaughtExceptionCaptureCallback(
      _fn: ((err: Error) => void) | null,
    ): void {},
    sourceMapsEnabled: false,
    setSourceMapsEnabled(_val: boolean): void {},
    ref(value: unknown): void {
      callRefMethod(value, "ref");
    },
    unref(value: unknown): void {
      callRefMethod(value, "unref");
    },
    openStdin() {
      stdinStream.resume?.();
      return stdinStream;
    },
    constrainedMemory(): number {
      return 0;
    },
    availableMemory(): number {
      return 512 * 1024 * 1024; // 512MB
    },

    on(evt, fn) {
      bus.on(evt, fn);
      return proc;
    },
    once(evt, fn) {
      bus.once(evt, fn);
      return proc;
    },
    off(evt, fn) {
      bus.off(evt, fn);
      return proc;
    },
    emit(evt, ...args) {
      return bus.emit(evt, ...args);
    },
    addListener(evt, fn) {
      bus.addListener(evt, fn);
      return proc;
    },
    removeListener(evt, fn) {
      bus.removeListener(evt, fn);
      return proc;
    },
    removeAllListeners(...evt) {
      bus.removeAllListeners(...evt);
      return proc;
    },
    listeners(evt) {
      return bus.listeners(evt);
    },
    listenerCount(evt) {
      return bus.listenerCount(evt);
    },
    prependListener(evt, fn) {
      bus.prependListener(evt, fn);
      return proc;
    },
    prependOnceListener(evt, fn) {
      bus.prependOnceListener(evt, fn);
      return proc;
    },
    eventNames() {
      return bus.eventNames();
    },
    setMaxListeners(n) {
      bus.setMaxListeners(n);
      return proc;
    },
    getMaxListeners() {
      return bus.getMaxListeners();
    },
  };

  proc.exitCode = undefined;
  proc.finalization = createFinalization(proc);
  const { emitWarning, printWarning } = createWarnings(proc);
  proc.emitWarning = emitWarning;
  bus.on("warning", printWarning);

  // (packages tell by this that they run in Node)
  Object.defineProperty(proc, Symbol.toStringTag, { value: "process", writable: true, enumerable: false, configurable: false });
  return proc;
}

export const process = buildProcessEnv();

export default process;
