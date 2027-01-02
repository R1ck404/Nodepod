// per-process Web Worker entry — each worker gets its own MemoryVolume, ScriptEngine, and NodepodShell
// I/O flows through postMessage using the protocol in worker-protocol.ts

import { MemoryVolume } from "../memory-volume.js";
import type { CompletedResponse } from "../polyfills/http.js";
import {
  installBodyReadLifetime,
  installFetchHeadersSetCookieParity,
  installNodeFetchClassParity,
} from "../polyfills/fetch-response.js";
import { installWasmWorkLifetime } from "../helpers/event-loop.js";
import type { SpawnChildOperation, SpawnChildOptions } from "../helpers/process-host.js";
import { endsProcess, signalExitCode, SignalReason } from "../helpers/signals.js";
import { trackCryptoKeys } from "../polyfills/crypto-keys.js";
import { allEnvironmentData, decodeTransfer, encodeTransfer } from "../polyfills/worker_threads.js";
import { ScriptEngine, setChildProcessPolyfill } from "../script-engine.js";
import {
  canFetchWasmBytesSync,
  fetchWasmBytesSync,
  setSqliteHostBridge,
  warmSqliteEngine,
  WASM_CACHE_PATH,
  WASM_SAB_HEADER_BYTES,
  WASM_SAB_MAX_BYTES,
} from "../polyfills/sqlite.js";
import { isInternalVfsPath } from "../constants/internal-vfs-paths.js";
import { applyFetchPolicy } from "../cross-origin.js";

installFetchHeadersSetCookieParity();
installNodeFetchClassParity();
installBodyReadLifetime();
// before the memory clamp (handleInit) wraps these, so its paths are held too
installWasmWorkLifetime();
if (globalThis.crypto?.subtle) trackCryptoKeys(globalThis.crypto.subtle);
// Node has none, and packages take it for the sign of a browser (sqlite.ts keeps its own)
delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
import { SyncChannelWorker } from "./sync-channel.js";
import { createLazyFsClient, createSharedTransformClient } from "./lazy-fs-client.js";
import { installWasmMemoryClamp } from "../helpers/wasm-memory-clamp.js";
import { attachWasmMessageMetadata, receiveWasmMessageMetadata } from "../helpers/wasm-message-metadata.js";
import type {
  MainToWorkerMessage,
  MainToWorker_ChildExit,
  MainToWorker_Init,
  MainToWorker_Exec,
  MainToWorker_Signal,
  MainToWorker_SpawnResult,
  ProcessPlace,
  VFSChange,
  VFSSnapshotEntry,
  WorkerToMainMessage,
  WorkerToMain_VFSBatch,
} from "./worker-protocol.js";

let _pid = 0;
let _place: ProcessPlace | undefined;
let _cwd = "/";
let _env: Record<string, string> = {};
let _shellOptions: import("../shell/shell-options.js").ShellOptions | undefined;
let _volume: MemoryVolume | null = null;
let _initialized = false;
let _abortController: AbortController | null = null;

// prevents echo loops — suppress vfs-write/delete while applying inbound vfs-sync
let _suppressVFSWatch = false;

let _shellInitialized = false;
let _shellMod: typeof import("../polyfills/child_process.js") | null = null;
let _syncChannelWorker: SyncChannelWorker | null = null;
let _sabEnabled = true;
// What the parent sends can arrive before the child_process module has loaded.
type ShellModule = typeof import("../polyfills/child_process.js");
const _earlyFromParent: Array<(shell: ShellModule) => void> = [];
function fromParent(event: (shell: ShellModule) => void): void {
  if (_shellMod) event(_shellMod);
  else _earlyFromParent.push(event);
}
let _cols = 80;
let _rows = 24;

const _spawnCallbacks = new Map<number, (result: MainToWorker_SpawnResult) => void>();
const _childOutputCallbacks = new Map<number, (stream: string, data: string) => void>();
const _childExitCallbacks = new Map<number, (exit: MainToWorker_ChildExit) => void>();
const _ipcCallbacks = new Map<number, (data: unknown) => void>();
const _ipcDisconnectCallbacks = new Map<number, () => void>();
let _nextRequestId = 1;
let _nextHttpClientId = 1;

const SQLITE_SAB_PENDING = 0;
const SQLITE_SAB_OK = 1;
const SQLITE_SAB_FAIL = 2;
const SQLITE_LOAD_TIMEOUT_MS = 30_000;

function cacheSqliteWasm(bytes: Uint8Array): void {
  const parent = WASM_CACHE_PATH.substring(0, WASM_CACHE_PATH.lastIndexOf("/"));
  if (parent && parent !== "/" && !_volume!.existsSync(parent)) {
    _volume!.mkdirSync(parent, { recursive: true });
  }
  _volume!.writeCacheSync(WASM_CACHE_PATH, bytes);
}

/**
 * Lets a cold DatabaseSync get the wasm while it waits: from the main thread
 * ("host"), or with a blocking request of its own ("request"). Null when
 * neither can work.
 */
function installSqliteHostBridge(): "host" | "request" | null {
  if (!_volume) {
    setSqliteHostBridge(null);
    return null;
  }
  if (typeof SharedArrayBuffer === "undefined") {
    // no way to wait for the main thread (the page isn't cross-origin
    // isolated), but a worker may make a blocking request of its own
    if (!canFetchWasmBytesSync()) {
      setSqliteHostBridge(null);
      return null;
    }
    setSqliteHostBridge({
      ensureWasmCached() {
        cacheSqliteWasm(fetchWasmBytesSync());
      },
    });
    return "request";
  }
  setSqliteHostBridge({
    ensureWasmCached() {
      const sab = new SharedArrayBuffer(WASM_SAB_HEADER_BYTES + WASM_SAB_MAX_BYTES);
      const ctrl = new Int32Array(sab, 0, 4);
      Atomics.store(ctrl, 0, SQLITE_SAB_PENDING);
      Atomics.store(ctrl, 1, 0);
      post({ type: "sqlite-preload", sab: ctrl });
      const waited = Atomics.wait(
        ctrl,
        0,
        SQLITE_SAB_PENDING,
        SQLITE_LOAD_TIMEOUT_MS,
      );
      if (waited === "timed-out") {
        throw new Error(
          `[node:sqlite] timed out waiting for ${WASM_CACHE_PATH} preload`,
        );
      }
      const status = Atomics.load(ctrl, 0);
      if (status !== SQLITE_SAB_OK) {
        throw new Error("[node:sqlite] host WASM preload failed");
      }
      const byteLength = Atomics.load(ctrl, 1);
      if (byteLength > 0) {
        cacheSqliteWasm(new Uint8Array(sab, WASM_SAB_HEADER_BYTES, byteLength).slice());
      }
    },
  });
  return "host";
}

const _httpClientCallbacks = new Map<
  number,
  {
    resolve: (resp: CompletedResponse) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

// vfs changes collected during a notification burst (declared before post(),
// which reads them)
type VfsOp = WorkerToMain_VFSBatch["ops"][number];
let _vfsBurstDepth = 0;
let _vfsBatch: VfsOp[] = [];
let _vfsBatchTransfer: Transferable[] = [];

// what starts with these may look for the files this process is still writing
const SETTLE_BEFORE = new Set<WorkerToMainMessage["type"]>([
  "exit",
  "shell-done",
  "spawn-request",
  "workerthread-request",
  "wasiworker-request",
]);

function post(msg: WorkerToMainMessage, transfer?: Transferable[]): void {
  if (SETTLE_BEFORE.has(msg.type)) _volume?.settleWrites();
  // vfs changes batched so far go first: the main thread sees everything in
  // the order it happened here
  if (_vfsBatch.length > 0) flushVfsBatch();
  (self as unknown as Worker).postMessage(attachWasmMessageMetadata(msg), transfer ?? []);
}

// vfs-write/vfs-delete ops collected during a notification burst (see
// MemoryVolume.onNotificationBurst): one message for a moved package instead
// of one per file
function queueVfsOp(op: VfsOp, transfer?: ArrayBuffer): void {
  if (_vfsBurstDepth === 0) {
    if ("deleted" in op) post({ type: "vfs-delete", path: op.path });
    else post({ type: "vfs-write", path: op.path, content: op.content, isDirectory: op.isDirectory }, transfer ? [transfer] : undefined);
    return;
  }
  _vfsBatch.push(op);
  if (transfer) _vfsBatchTransfer.push(transfer);
}

function flushVfsBatch(): void {
  const ops = _vfsBatch;
  const transfer = _vfsBatchTransfer;
  _vfsBatch = [];
  _vfsBatchTransfer = [];
  if (ops.length === 0) return;
  (self as unknown as Worker).postMessage({ type: "vfs-batch", ops } satisfies WorkerToMain_VFSBatch, transfer);
}

// esbuild-engine asks the main thread for the session's compiled esbuild
// module instead of fetching and compiling its own copy. Once received it is
// kept: a recycled esbuild instance (see esbuild-engine.ts) starts from it
// again, and it stays alive anyway while this process runs esbuild.
let _esbuildModule: WebAssembly.Module | null = null;
let _esbuildModuleWaiters: Array<(mod: WebAssembly.Module | null) => void> | null = null;
(globalThis as any).__nodepodRequestEsbuildModule = (): Promise<WebAssembly.Module | null> =>
  new Promise((resolve) => {
    if (_esbuildModule) {
      resolve(_esbuildModule);
      return;
    }
    if (!_esbuildModuleWaiters) {
      _esbuildModuleWaiters = [];
      post({ type: "esbuild-module-request" });
    }
    _esbuildModuleWaiters.push(resolve);
  });

function postStdout(data: string): void {
  post({ type: "stdout", data });
}

function postStderr(data: string): void {
  post({ type: "stderr", data });
}

let _hasPostedExit = false;
// what ends this process, while its shell still stops
let _endSignal: string | undefined;
function postExit(exitCode: number, stdout: string, stderr: string, signal = _endSignal): void {
  if (_hasPostedExit) return;
  _hasPostedExit = true;
  if (signal) exitCode = signalExitCode(signal);
  post({ type: "exit", exitCode, stdout, stderr, ...(signal ? { signal } : {}) });
}

function postError(message: string, stack?: string): void {
  post({ type: "error", message, stack });
}

function postCwdChange(cwd: string): void {
  post({ type: "cwd-change", cwd });
}

function postStdinRawStatus(isRaw: boolean): void {
  post({ type: "stdin-raw-status", isRaw });
}

self.addEventListener("message", (ev: MessageEvent) => {
  if (!ev?.data?.type) return;
  const msg = receiveWasmMessageMetadata(ev.data) as MainToWorkerMessage;

  switch (msg.type) {
    case "probe":
      post({ type: "probe-ready" });
      break;
    case "esbuild-module": {
      if (msg.module) _esbuildModule = msg.module;
      const waiters = _esbuildModuleWaiters ?? [];
      _esbuildModuleWaiters = null;
      for (const resolve of waiters) resolve(msg.module);
      break;
    }
    case "init":
      void handleInit(msg);
      break;
    case "exec":
      handleExec(msg);
      break;
    case "stdin":
      handleStdin(msg.data, msg.end, msg.forwarded);
      break;
    case "signal":
      handleSignal(msg);
      break;
    case "resize":
      _cols = msg.cols;
      _rows = msg.rows;
      // push to the currently running script's process.stdout/stderr/stdin
      // so TUI libraries (blessed, ink etc.) get a 'resize' event mid-run
      if (_shellMod) {
        try {
          _shellMod.notifyTerminalResize?.(msg.cols, msg.rows);
        } catch {
          // swallow, size sync isn't critical enough to crash the worker
        }
      }
      break;
    case "vfs-sync":
      handleVFSSync(msg);
      break;
    case "vfs-snapshot":
      if (_volume) {
        _suppressVFSWatch = true;
        try {
          _volume.mountBinarySnapshot(msg.snapshot, false);
        } finally {
          _suppressVFSWatch = false;
        }
      }
      break;
    case "vfs-invalidate":
      // large-file change: drop local copy, re-pull lazily on next access
      if (_volume) {
        _suppressVFSWatch = true;
        try {
          _volume.markLazyInvalidated(msg.path);
        } finally {
          _suppressVFSWatch = false;
        }
      }
      break;
    case "vfs-relist":
      _volume?.relistLazy(msg.paths);
      break;
    case "vfs-chunk":
      handleVFSChunk(msg);
      break;
    case "spawn-result":
      _spawnCallbacks.get(msg.requestId)?.(msg);
      _spawnCallbacks.delete(msg.requestId);
      break;
    case "child-output": {
      const cb = _childOutputCallbacks.get(msg.requestId);
      if (cb) cb(msg.stream, msg.data);
      break;
    }
    case "child-exit": {
      const cb = _childExitCallbacks.get(msg.requestId);
      if (cb) {
        _childExitCallbacks.delete(msg.requestId);
        _childOutputCallbacks.delete(msg.requestId);
        cb(msg);
      }
      break;
    }
    case "ipc-message": {
      const ipcMsg = msg as any;
      // worker_threads messages can carry transferred MessagePorts
      const data = ipcMsg.ports?.length
        ? decodeTransfer(ipcMsg.data, ipcMsg.ports)
        : ipcMsg.data;
      if (ipcMsg.targetRequestId !== undefined) {
        // we're the parent — route to the fork callback for a child
        const ipcCb = _ipcCallbacks.get(ipcMsg.targetRequestId);
        if (ipcCb) ipcCb(data);
      } else {
        // we're the forked child
        fromParent((shell) => shell.receiveFromParent(data));
      }
      break;
    }
    case "ipc-disconnect": {
      if (msg.targetRequestId !== undefined) {
        _ipcCallbacks.delete(msg.targetRequestId);
        _ipcDisconnectCallbacks.get(msg.targetRequestId)?.();
        _ipcDisconnectCallbacks.delete(msg.targetRequestId);
      } else {
        fromParent((shell) => shell.endParentChannel());
      }
      break;
    }
    case "http-request":
      handleHttpRequest(msg as any);
      break;
    case "http-client-response":
      handleHttpClientResponse(msg as any);
      break;
    case "ws-upgrade":
      handleWsUpgrade(msg as any);
      break;
    case "ws-data":
      handleWsData(msg as any);
      break;
    case "ws-close":
      handleWsClose(msg as any);
      break;
    default:
      break;
  }
});

async function handleInit(msg: MainToWorker_Init): Promise<void> {
  // WASI/napi-rs modules loaded by this process start with the memory they
  // declare instead of their loader's fixed (often 1 GiB) reservation
  installWasmMemoryClamp();
  _pid = msg.pid;
  _place = msg.place;
  _cwd = msg.cwd || "/";
  _env = msg.env || {};
  _shellOptions = msg.shell;
  if (msg.fetchPolicy) applyFetchPolicy(msg.fetchPolicy);

  _volume = MemoryVolume.fromBinarySnapshot(msg.snapshot);
  _volume.setBulkMountHandler((snapshot) => {
    const data = snapshot.data.slice(0);
    post({ type: "vfs-snapshot", snapshot: { ...snapshot, data } }, [data]);
  });

  // lean spawn mode: snapshot excluded heavy dirs (node_modules etc.) —
  // install a synchronous fallback that pulls misses from the main thread.
  // needs SAB for Atomics.wait; without it main falls back to full snapshots.
  if (
    msg.snapshot.lazyDirNames &&
    msg.snapshot.lazyDirNames.length > 0 &&
    msg.lazyFsPort &&
    typeof SharedArrayBuffer !== "undefined"
  ) {
    _volume.setMissHandler(
      createLazyFsClient(msg.lazyFsPort),
      msg.snapshot.lazyDirNames,
    );
    // module loader: share package transforms with every other process
    (globalThis as { __nodepodSharedTransforms?: unknown }).__nodepodSharedTransforms =
      createSharedTransformClient(msg.lazyFsPort, msg.transformScopes);
  }

  // watch local writes and forward to main — suppressed during inbound vfs-sync to prevent echo
  _volume.watch("/", { recursive: true }, (event, filename) => {
    if (!filename || _suppressVFSWatch || isInternalVfsPath(filename)) return;
    try {
      // existence and kind in one lookup, no stat object
      const kind = _volume!.kindSync(filename);
      if (kind !== null) {
        if (kind === "directory") {
          queueVfsOp({ path: filename, content: new ArrayBuffer(0), isDirectory: true });
        } else {
          const data = _volume!.readFileSync(filename);
          // must copy into a fresh ArrayBuffer — if the Uint8Array is backed by SAB (e.g. esbuild-wasm or any napi-rs wasm32-wasip1-threads module writing from shared memory), both .buffer.slice() and .slice() return SAB, which isn't transferable
          // postMessage would throw DataCloneError, the catch swallows it, main-thread VFS never learns about the write — this was what caused Vite dep-optimizer 504s (.vite/deps/*.js missing) and downstream 404s
          const buffer = new ArrayBuffer(data.byteLength);
          new Uint8Array(buffer).set(data);
          queueVfsOp({ path: filename, content: buffer, isDirectory: false }, buffer);
        }
      } else {
        queueVfsOp({ path: filename, deleted: true });
      }
    } catch {
      /* ignore */
    }
  });

  _volume.onNotificationBurst((start) => {
    if (start) {
      _vfsBurstDepth++;
      return;
    }
    if (_vfsBurstDepth > 0 && --_vfsBurstDepth === 0) flushVfsBatch();
  });

  // metadata changes fire no watchers, so they get their own channel
  _volume.onMetaChange((path, change) => {
    if (_suppressVFSWatch || isInternalVfsPath(path)) return;
    post({ type: "vfs-meta", path, ...change });
  });

  if (msg.syncBuffer) {
    _syncChannelWorker = new SyncChannelWorker(msg.syncBuffer);
  }
  // if main had SAB off, neither buffer was sent
  _sabEnabled = !!msg.syncBuffer;

  // installs leave their package pack to the main thread, which has the same
  // files: the install is over as soon as they are in place
  if (msg.deferPackSave) {
    (globalThis as { __nodepodDeferPackSave?: (key: string) => boolean }).__nodepodDeferPackSave = (key) => {
      post({ type: "pack-save", key });
      return true;
    };
  }

  const sqliteBridge = installSqliteHostBridge();

  if (msg.sqliteStartup === "bytes") {
    // have the main thread cache the bytes for the processes an install
    // runs, without holding this one up while they download
    if (sqliteBridge === "host") post({ type: "sqlite-preload", sab: null });
  } else if (msg.sqliteStartup === "engine" || !sqliteBridge) {
    // without a bridge (no SharedArrayBuffer and no blocking requests) a cold
    // DatabaseSync has no synchronous way to get the wasm, so the engine must
    // be ready before user code runs
    try {
      await warmSqliteEngine();
    } catch (err) {
      console.warn("[node:sqlite] automatic initialization failed:", err);
    }
  }
  // lazy: most processes never touch node:sqlite; the first DatabaseSync
  // blocks on the bridge for the bytes and instantiates in place

  _initialized = true;
  post({ type: "ready", pid: _pid });
}

async function ensureShell(): Promise<typeof import("../polyfills/child_process.js")> {
  if (!_shellMod) {
    _shellMod = await import("../polyfills/child_process.js");
    // must be eager — sync require('child_process') needs this before any microtask fires
    setChildProcessPolyfill(_shellMod);
    for (const event of _earlyFromParent.splice(0)) event(_shellMod);
  }
  if (!_shellInitialized && _volume) {
    _shellMod.initShellExec(_volume, { cwd: _cwd, env: _env, shell: _shellOptions, place: _place });
    _shellMod.setProcessControl(processControl);
    for (const early of _earlyStdin.splice(0)) handleStdin(early.data, early.end, early.forwarded);
    if (_syncChannelWorker) {
      _shellMod.setSyncChannel(_syncChannelWorker);
    }
    _shellMod.setSabEnabled(_sabEnabled);
    _shellMod.setSpawnChildCallback(spawnChild);
    const wtMod = await import("../polyfills/worker_threads.js");
    wtMod.setWorkerThreadForkCallback(workerThreadFork);
    const httpMod = await import("../polyfills/http.js");
    httpMod.setServerListenCallback((port: number) => {
      post({ type: "server-listen", port, hostname: "0.0.0.0" });
    });
    httpMod.setServerCloseCallback((port: number) => {
      post({ type: "server-close", port });
    });
    httpMod.setHttpClientBridge((port, method, path, headers, body) =>
      new Promise((resolve, reject) => {
        const requestId = _nextHttpClientId++;
        const timer = setTimeout(() => {
          _httpClientCallbacks.delete(requestId);
          reject(new Error(`HTTP client request timed out for localhost:${port}${path}`));
        }, 30_000);
        _httpClientCallbacks.set(requestId, {
          resolve: (resp) => {
            clearTimeout(timer);
            resolve(resp);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
          timer,
        });
        post({
          type: "http-client-request",
          requestId,
          port,
          method,
          path,
          headers,
          body: body ? body.toString("utf8") : null,
        });
      }),
    );
    _shellInitialized = true;
  }
  return _shellMod;
}

async function handleExec(msg: MainToWorker_Exec): Promise<void> {
  if (!_volume) {
    postStderr("Error: VFS not initialized\n");
    postExit(1, "", "Error: VFS not initialized\n");
    return;
  }

  _abortController = new AbortController();

  if (msg.cwd) {
    _cwd = msg.cwd;
    // sync shell cwd too, otherwise it keeps its old one
    if (_shellMod) _shellMod.setShellCwd(msg.cwd);
  }
  if (msg.env) Object.assign(_env, msg.env);

  if (msg.isShell) {
    await handleShellExec(msg);
  } else {
    await handleFileExec(msg);
  }
}

async function handleShellExec(msg: MainToWorker_Exec): Promise<void> {
  const shellCmd = msg.shellCommand || "";
  const persistent = !!msg.persistent;

  try {
    const shell = await ensureShell();

    shell.setStreamingCallbacks({
      onStdout: postStdout,
      onStderr: postStderr,
      signal: _abortController!.signal,
      getCols: () => _cols,
      getRows: () => _rows,
      onRawModeChange: postStdinRawStatus,
      isTTY: msg.isTTY,
    });

    // shellExec(), NOT child_process.exec() — the latter spawns a new worker and recurses.
    // The output was posted while it ran.
    shell.shellExec(shellCmd, {}, (error) => {
      // don't clearStreamingCallbacks here — background children (e.g. vite dev) still need the sinks, cleaned up on worker termination

      const newCwd = shell.getShellCwd();
      if (newCwd !== _cwd) {
        _cwd = newCwd;
        postCwdChange(newCwd);
      }

      postStdinRawStatus(false);

      const exitCode = error ? ((error as any).code ?? 1) : 0;
      if (persistent) post({ type: "shell-done", exitCode, stdout: "", stderr: "" });
      else postExit(exitCode, "", "");
    });
  } catch (e: any) {
    postError(e?.message || String(e), e?.stack);
    if (persistent) {
      post({ type: "shell-done", exitCode: 1, stdout: "", stderr: e?.message || String(e) });
    } else {
      postExit(1, "", e?.message || String(e));
    }
  }
}

// file execution (node script.js)
async function handleFileExec(msg: MainToWorker_Exec): Promise<void> {
  const filePath = msg.filePath;
  const args = msg.args || [];

  try {
    const shell = await ensureShell();

    if (msg.ipc) {
      shell.setParentChannel({
        transport: {
          send: (data: unknown) => post({ type: "ipc-message", data }),
          close: () => post({ type: "ipc-disconnect" }),
        },
        serialization: msg.ipc,
      });
    }

    let workerThreadsOverride: {
      isMainThread: boolean;
      parentPort: unknown;
      workerData: unknown;
      threadId: number;
    } | undefined;

    if (msg.isWorkerThread) {
      const { MessagePort, prepareWorkerMessage, receiveEnvironmentData } = await import("../polyfills/worker_threads.js");
      if (msg.environmentData) receiveEnvironmentData(msg.environmentData);
      const pp = new MessagePort();
      const pendingParentMessages: unknown[] = [];
      const flushParentMessages = () => {
        if (pp.listenerCount("message") === 0) return;
        for (const data of pendingParentMessages.splice(0)) {
          pp.emit("message", data);
        }
      };
      // Preserve eager Worker.postMessage() calls until user code attaches
      // its listener. MessagePort itself refs the loop only while listened to,
      // so finite workers without a parentPort listener can still exit.
      const addListener = pp.addListener.bind(pp);
      pp.addListener = ((name: string, handler: (...args: any[]) => void) => {
        addListener(name, handler);
        if (name === "message") flushParentMessages();
        return pp;
      }) as typeof pp.addListener;
      pp.on = pp.addListener;
      const prependListener = pp.prependListener.bind(pp);
      pp.prependListener = ((
        name: string,
        handler: (...args: any[]) => void,
      ) => {
        prependListener(name, handler);
        if (name === "message") flushParentMessages();
        return pp;
      }) as typeof pp.prependListener;
      pp.postMessage = (value: unknown, transferList?: readonly unknown[]) => {
        const { data, ports } = encodeTransfer(prepareWorkerMessage(value), transferList);
        post({ type: "ipc-message", data, ports: ports as unknown as MessagePort[] }, ports as unknown as Transferable[]);
      };

      shell.setParentReceiver({
        receive(data) {
          if (pp.listenerCount("message") === 0) pendingParentMessages.push(data);
          else pp.emit("message", data);
        },
        end() {},
      });

      workerThreadsOverride = {
        isMainThread: false,
        parentPort: pp,
        workerData: msg.workerData ?? null,
        threadId: msg.threadId ?? 0,
      };
    }

    shell.setStreamingCallbacks({
      onStdout: postStdout,
      onStderr: postStderr,
      signal: _abortController!.signal,
      getCols: () => _cols,
      getRows: () => _rows,
      onRawModeChange: postStdinRawStatus,
      isTTY: msg.isTTY,
    });

    const ctx = {
      programs: shell.runningPrograms(),
      cwd: _cwd,
      env: _env,
      volume: _volume!,
      exec: async (cmd: string, opts?: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal }) => {
        // needed for ShellContext type compat
        return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
          shell.shellExec(cmd, opts ?? {}, (error, stdout, stderr) => {
            resolve({ stdout, stderr, exitCode: error ? ((error as any).code ?? 1) : 0 });
          });
        });
      },
    };

    const result = await shell.executeNodeBinary(filePath, args, ctx, {
      execArgv: msg.execArgv,
      argv0: msg.argv0,
      workerThreadsOverride,
      // (the main thread keeps what came while it ran)
      isStreamed: true,
    });

    shell.clearStreamingCallbacks();
    postExit(result.exitCode, "", "", result.signal);
  } catch (e: any) {
    // safety net — executeNodeBinary handles its own errors, but just in case
    const errMsg = e?.message || String(e);
    postStderr(`Error: ${errMsg}\n`);
    postExit(1, "", errMsg);
  }
}

// stdin that arrives while the worker is still loading child_process
const _earlyStdin: Array<{ data: string; end: boolean; forwarded: boolean }> = [];
// children started with inherited stdin that haven't exited, by request id
const _inheritStdinRequests = new Set<number>();

// A script in this worker reads stdin directly. Otherwise the input belongs to
// children that inherit it: the main thread forwards it to those it has
// started (`forwarded`), this worker relays it to those it has asked for but
// the main thread has not started yet, and with neither, child_process keeps
// it for the next reader, as a terminal keeps typed-ahead input.
function handleStdin(data: string, end = false, forwarded = false): void {
  if (!_shellMod) {
    _earlyStdin.push({ data, end, forwarded });
    return;
  }
  try {
    if (!_shellMod.hasLiveStdin()) {
      if (forwarded) return;
      if (_inheritStdinRequests.size > 0) {
        for (const requestId of _inheritStdinRequests) {
          post({ type: "child-stdin", requestId, data, ...(end ? { end: true } : {}) });
        }
        return;
      }
    }
    if (end) _shellMod.endStdin();
    else _shellMod.sendStdin(data);
  } catch {
    /* ignore */
  }
}

function handleSignal({ signal, fromProgram, shellPid }: MainToWorker_Signal): void {
  if (shellPid !== undefined) {
    _shellMod?.signalShell(shellPid, signal);
  } else if (fromProgram) {
    post({ type: "signal-received" });
    if (_shellMod) _shellMod.receiveSignal(signal, endBySignal);
    else if (endsProcess(signal)) endBySignal(signal);
  } else if (signal === "SIGINT" || signal === "SIGTERM") {
    // whoever runs all processes wants this one to end, but its program may
    // clean up first
    const abort = (): void => _abortController?.abort(new SignalReason(signal, true));
    if (_shellMod?.tellPrograms(signal)) setTimeout(abort, _shellMod.SIGNAL_GRACE_MS);
    else abort();
  }
}

function endBySignal(signal: string): void {
  _endSignal ??= signal;
  _abortController?.abort(new SignalReason(signal));
  // (what the shell still prints comes first)
  setTimeout(() => postExit(0, "", ""), 0);
}

// What only the main thread knows of other processes. The answer comes through
// shared memory, as process.kill() waits for it.
function ask(question: (syncSlot: number) => WorkerToMainMessage): { exitCode: number; stdout: string } | null {
  if (!_syncChannelWorker) return null;
  const syncSlot = _syncChannelWorker.allocateSlot();
  post(question(syncSlot));
  return _syncChannelWorker.waitForResult(syncSlot, Infinity, () => post({ type: "sync-more", syncSlot }));
}

const processControl: import("../polyfills/child_process.js").ProcessControl = {
  kill: (pid, signal) =>
    ask((syncSlot) => ({ type: "process-kill", pid, signal, syncSlot }))?.exitCode === 0 ? true : null,
  list: () => JSON.parse(ask((syncSlot) => ({ type: "process-list", syncSlot }))?.stdout ?? "[]"),
  announceShell: (pid, command) => post({ type: "shell-announce", pid, command }),
  listensTo: (signals) => post({ type: "signal-listeners", signals }),
  get catchUp() {
    return _volume?.canPull ? catchUp : null;
  },
};

// What a program runs with execSync() may have changed files. This gets their
// names; what is in them comes when something reads them.
function catchUp(): void {
  const answer = ask((syncSlot) => ({ type: "vfs-catch-up", syncSlot }));
  const changes: VFSChange[] = JSON.parse(answer?.stdout ?? "[]");
  if (!_volume || !changes.length) return;
  // (who watches them hears of it later, as in Node)
  const tell = _volume.quietly(() => {
    for (const change of changes) applyChange(change);
  });
  setTimeout(() => {
    _suppressVFSWatch = true;
    try {
      tell();
    } finally {
      _suppressVFSWatch = false;
    }
  }, 0);
}

function applyChange([path, kind, target]: VFSChange): void {
  const volume = _volume!;
  if (kind === "listing") {
    volume.relistLazy([path]);
  } else if (kind === "gone") {
    handleVFSSync({ path, content: null, isDirectory: false });
  } else {
    const folder = kind === "directory" ? path : path.slice(0, path.lastIndexOf("/"));
    if (folder) handleVFSSync({ path: folder, content: new ArrayBuffer(0), isDirectory: true });
    if (kind === "file") volume.markLazyInvalidated(path, true);
    if (kind !== "link") return;
    handleVFSSync({ path, content: null, isDirectory: false });
    _suppressVFSWatch = true;
    try {
      volume.symlinkSync(target!, path);
    } catch {
      // (something else is there by now)
    } finally {
      _suppressVFSWatch = false;
    }
  }
}

function handleVFSSync(msg: { path: string; content: ArrayBuffer | null; isDirectory: boolean }): void {
  if (!_volume) return;
  // suppress watcher — these came from another worker, don't echo back
  _suppressVFSWatch = true;
  try {
    if (msg.content === null) {
      if (_volume.existsSync(msg.path)) {
        const stat = _volume.statSync(msg.path);
        if (stat.isDirectory()) {
          // recursive — match main-thread VFSBridge._rmTree; non-recursive
          // rmdirSync fails (swallowed) and leaves peer dirs stale
          _volume.removeTreeSync(msg.path);
        } else {
          _volume.unlinkSync(msg.path);
        }
      }
    } else if (msg.isDirectory) {
      if (!_volume.existsSync(msg.path)) {
        _volume.mkdirSync(msg.path, { recursive: true });
      }
    } else {
      const parentDir = msg.path.substring(0, msg.path.lastIndexOf("/")) || "/";
      if (parentDir !== "/" && !_volume.existsSync(parentDir)) {
        _volume.mkdirSync(parentDir, { recursive: true });
      }
      _volume.writeFileSync(msg.path, new Uint8Array(msg.content));
    }
  } catch {
    /* ignore */
  } finally {
    _suppressVFSWatch = false;
  }
}

let _vfsChunks: Array<{ data: ArrayBuffer; manifest: VFSSnapshotEntry[] } | null> = [];

function handleVFSChunk(msg: { chunkIndex: number; totalChunks: number; data: ArrayBuffer; manifest: VFSSnapshotEntry[] }): void {
  _vfsChunks[msg.chunkIndex] = { data: msg.data, manifest: msg.manifest };
  const received = _vfsChunks.filter(Boolean).length;
  if (received === msg.totalChunks) {
    _suppressVFSWatch = true;
    try {
      if (_volume) {
        const totalBytes = _vfsChunks.reduce((sum, chunk) => sum + (chunk?.data.byteLength ?? 0), 0);
        const combined = new ArrayBuffer(totalBytes);
        const combinedView = new Uint8Array(combined);
        const manifest: VFSSnapshotEntry[] = [];
        let baseOffset = 0;
        for (const chunk of _vfsChunks) {
          if (!chunk) continue;
          combinedView.set(new Uint8Array(chunk.data), baseOffset);
          for (const entry of chunk.manifest) {
            manifest.push({ ...entry, offset: entry.isDirectory ? 0 : entry.offset + baseOffset });
          }
          baseOffset += chunk.data.byteLength;
        }
        _volume.mountBinarySnapshot({ data: combined, manifest }, false);
      }
    } finally {
      _suppressVFSWatch = false;
    }
    _vfsChunks = [];
  }
}

async function handleHttpRequest(msg: {
  requestId: number;
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | ArrayBuffer | null;
}): Promise<void> {
  try {
    const httpMod = await import("../polyfills/http.js");
    const server = httpMod.getServer(msg.port);
    if (!server) {
      post({
        type: "http-response",
        requestId: msg.requestId,
        statusCode: 503,
        statusMessage: "Service Unavailable",
        headers: { "Content-Type": "text/plain" },
        body: `No server on port ${msg.port}`,
      } as any);
      return;
    }

    const { Buffer } = await import("../polyfills/buffer.js");
    // binary request bodies arrive as a transferred ArrayBuffer (wrapped, not copied)
    const bodyBuf = msg.body ? (Buffer.from(msg.body as string) as any) : undefined;
    const result = await server.dispatchRequest(
      msg.method,
      msg.path,
      msg.headers,
      bodyBuf,
    );
    // transfer body as ArrayBuffer so UTF-8 doesn't corrupt binary data
    // the copy below is load-bearing: if result.body is a Uint8Array over SAB (e.g. bytes from rolldown-WASM transforms or any napi-rs wasm32-wasip1-threads module), bytes.buffer.slice() returns a new SAB, not a regular ArrayBuffer
    // SAB isn't transferable per the structured-clone spec, so postMessage throws DataCloneError, the catch returns 500 text/plain, and the browser rejects it as JS module with NS_ERROR_CORRUPTED_CONTENT
    // fresh ArrayBuffer + Uint8Array.set guarantees a plain ArrayBuffer regardless of source backing
    let bodyVal: string | ArrayBuffer = "";
    const transferList: Transferable[] = [];
    if (result.body) {
      if (typeof result.body === "string") {
        bodyVal = result.body;
      } else if (result.body instanceof Uint8Array || Buffer.isBuffer(result.body)) {
        const bytes = result.body instanceof Uint8Array ? result.body : new Uint8Array(result.body);
        if (
          httpMod.isOwnedResponseBody(bytes) &&
          bytes.buffer instanceof ArrayBuffer &&
          bytes.byteOffset === 0 &&
          bytes.byteLength === bytes.buffer.byteLength
        ) {
          // the response's own fresh buffer: hand it over as is
          bodyVal = bytes.buffer;
          transferList.push(bytes.buffer);
        } else {
          const ab = new ArrayBuffer(bytes.byteLength);
          new Uint8Array(ab).set(bytes);
          bodyVal = ab;
          transferList.push(ab);
        }
      } else {
        bodyVal = String(result.body);
      }
    }

    post({
      type: "http-response",
      requestId: msg.requestId,
      statusCode: result.statusCode,
      statusMessage: result.statusMessage,
      headers: result.headers,
      body: bodyVal,
    } as any, transferList);
  } catch (e: any) {
    console.error(`[DEBUG] handleHttpRequest caught:`, e?.message, "\nStack:", e?.stack?.split?.("\n")?.slice(0, 8)?.join("\n"));
    post({
      type: "http-response",
      requestId: msg.requestId,
      statusCode: 500,
      statusMessage: "Internal Server Error",
      headers: { "Content-Type": "text/plain" },
      body: e?.message || "Internal Server Error",
    } as any);
  }
}

function handleHttpClientResponse(msg: {
  requestId: number;
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[]>;
  body: string | ArrayBuffer;
  connectionRefused?: boolean;
}): void {
  const entry = _httpClientCallbacks.get(msg.requestId);
  if (!entry) return;
  _httpClientCallbacks.delete(msg.requestId);
  clearTimeout(entry.timer);
  if (msg.connectionRefused) {
    const err = new Error("connect ECONNREFUSED") as NodeJS.ErrnoException;
    err.code = "ECONNREFUSED";
    err.errno = -111;
    (err as any).syscall = "connect";
    entry.reject(err);
    return;
  }
  void (async () => {
    const { Buffer } = await import("../polyfills/buffer.js");
    let bodyVal: Buffer | string | null = null;
    if (msg.body instanceof ArrayBuffer) {
      bodyVal = Buffer.from(new Uint8Array(msg.body));
    } else if (typeof msg.body === "string") {
      bodyVal = msg.body.length > 0 ? msg.body : null;
    }
    entry.resolve({
      statusCode: msg.statusCode,
      statusMessage: msg.statusMessage,
      headers: msg.headers,
      body:
        bodyVal == null
          ? Buffer.alloc(0)
          : typeof bodyVal === "string"
            ? Buffer.from(bodyVal)
            : bodyVal,
    });
  })().catch((err) => {
    entry.reject(err instanceof Error ? err : new Error(String(err)));
  });
}

// active WS connections: uid → socket (TcpSocket in the worker)
const _wsConnections = new Map<string, any>();

async function handleWsUpgrade(msg: {
  uid: string;
  port: number;
  path: string;
  headers: Record<string, string>;
}): Promise<void> {
  try {
    const httpMod = await import("../polyfills/http.js");
    const { encodeFrame, decodeFrame } = httpMod;
    const { Buffer } = await import("../polyfills/buffer.js");

    const server = httpMod.getServer(msg.port);
    if (!server) {
      post({ type: "ws-frame", uid: msg.uid, kind: "error", message: `No server on port ${msg.port}` } as any);
      return;
    }

    const { socket } = server.dispatchUpgrade(msg.path || "/", msg.headers);

    let outboundBuf = new Uint8Array(0);
    let handshakeDone = false;

    // intercept socket.write, decode WS frames, relay to main thread
    socket.write = ((
      chunk: Uint8Array | string,
      encOrCb?: string | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean => {
      const raw = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk);
      const fn = typeof encOrCb === "function" ? encOrCb : cb;

      if (!handshakeDone) {
        const text = new TextDecoder().decode(raw);
        if (text.startsWith("HTTP/1.1 101")) {
          handshakeDone = true;
          post({ type: "ws-frame", uid: msg.uid, kind: "open" } as any);
          if (fn) queueMicrotask(() => fn(null));
          return true;
        }
      }

      const merged = new Uint8Array(outboundBuf.length + raw.length);
      merged.set(outboundBuf, 0);
      merged.set(raw, outboundBuf.length);
      outboundBuf = merged;

      while (outboundBuf.length >= 2) {
        const frame = decodeFrame(outboundBuf);
        if (!frame) break;
        outboundBuf = outboundBuf.slice(frame.consumed);

        switch (frame.op) {
          case 0x01: { // TEXT
            const text = new TextDecoder().decode(frame.data);
            post({ type: "ws-frame", uid: msg.uid, kind: "text", data: text } as any);
            break;
          }
          case 0x02: // BINARY
            post({ type: "ws-frame", uid: msg.uid, kind: "binary", bytes: Array.from(frame.data) } as any);
            break;
          case 0x08: { // CLOSE
            const code = frame.data.length >= 2 ? (frame.data[0] << 8) | frame.data[1] : 1000;
            post({ type: "ws-frame", uid: msg.uid, kind: "close", code } as any);
            _wsConnections.delete(msg.uid);
            break;
          }
          case 0x09: // ping, send pong back
            socket._feedData(Buffer.from(encodeFrame(0x0A, frame.data, true)));
            break;
        }
      }

      if (fn) queueMicrotask(() => fn(null));
      return true;
    }) as any;

    _wsConnections.set(msg.uid, socket);
  } catch (e: any) {
    post({ type: "ws-frame", uid: msg.uid, kind: "error", message: e?.message || "WS upgrade failed" } as any);
  }
}

function handleWsData(msg: { uid: string; frame: number[] }): void {
  const socket = _wsConnections.get(msg.uid);
  if (!socket) return;
  try {
    const { Buffer } = require("../polyfills/buffer");
    socket._feedData(Buffer.from(new Uint8Array(msg.frame)));
  } catch { /* ignore */ }
}

function handleWsClose(msg: { uid: string; code: number }): void {
  const socket = _wsConnections.get(msg.uid);
  if (!socket) return;
  try {
    const codeBuf = new Uint8Array(2);
    codeBuf[0] = (msg.code >> 8) & 0xff;
    codeBuf[1] = msg.code & 0xff;
    const { encodeFrame } = require("../polyfills/http");
    const { Buffer } = require("../polyfills/buffer");
    socket._feedData(Buffer.from(encodeFrame(0x08, codeBuf, true)));
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
  _wsConnections.delete(msg.uid);
}

// starts a thread of worker_threads: posts "workerthread-request" with workerData/threadId
function workerThreadFork(
  modulePath: string,
  opts: {
    workerData: unknown;
    threadId: number;
    isEval?: boolean;
    rawWasi?: boolean;
    argv?: string[];
    cwd: string;
    env: Record<string, string>;
    onMessage: (data: unknown) => void;
    onError: (err: Error) => void;
    onExit: (code: number) => void;
    onOnline?: () => void;
    onStdout?: (data: string) => void;
    onStderr?: (data: string) => void;
  },
): {
  postMessage: (data: unknown, transferList?: readonly unknown[]) => void;
  sendStdin: (data: string) => void;
  endStdin: () => void;
  terminate: () => void;
  requestId: number;
} {
  const requestId = _nextRequestId++;

  _ipcCallbacks.set(requestId, (data: unknown) => {
    if (data && typeof data === "object" && "__nodepod_broker_ready__" in data) {
      opts.onOnline?.();
      return;
    }
    if (data && typeof data === "object" && "__nodepod_worker_error__" in data) {
      opts.onError(new Error(String((data as any).__nodepod_worker_error__)));
      return;
    }
    opts.onMessage(data);
  });

  _spawnCallbacks.set(requestId, (result: any) => {
    if (result.error) {
      _ipcCallbacks.delete(requestId);
      // a thread that never started still exits, so terminate() settles
      try {
        opts.onError(new Error(result.error));
      } finally {
        opts.onExit(1);
      }
      return;
    }

    _childOutputCallbacks.set(requestId, (stream: string, data: string) => {
      if (stream === "stdout") {
        opts.onStdout?.(data);
      } else {
        opts.onStderr?.(data);
      }
    });

    _childExitCallbacks.set(requestId, ({ exitCode }) => {
      _ipcCallbacks.delete(requestId);
      opts.onExit(exitCode);
    });
  });

  if (opts.rawWasi) {
    post({
      type: "wasiworker-request",
      requestId,
      source: modulePath,
      name: `napi-wasi-${opts.threadId}`,
      workerData: opts.workerData,
    } as any);
  } else {
    post({
      type: "workerthread-request",
      requestId,
      modulePath,
      isEval: opts.isEval,
      args: opts.argv ?? [],
      cwd: opts.cwd,
      env: opts.env,
      workerData: opts.workerData,
      threadId: opts.threadId,
      environmentData: allEnvironmentData(),
    } as any);
  }

  return {
    requestId,
    postMessage: (value: unknown, transferList?: readonly unknown[]) => {
      const { data, ports } = encodeTransfer(value, transferList);
      post({
        type: "ipc-message",
        targetRequestId: requestId,
        data,
        ports: ports as unknown as MessagePort[],
      }, ports as unknown as Transferable[]);
    },
    sendStdin: (data: string) => {
      post({ type: "child-stdin", requestId, data });
    },
    endStdin: () => {
      post({ type: "child-stdin", requestId, data: "", end: true });
    },
    terminate: () => {
      _ipcCallbacks.delete(requestId);
      if (opts.rawWasi) {
        // the WASI worker's owner reports its exit itself
        post({ type: "wasiworker-terminate", requestId } as any);
        _childOutputCallbacks.delete(requestId);
        _childExitCallbacks.delete(requestId);
      } else {
        // the exit callback stays: it reports the thread's exit
        post({ type: "child-signal", requestId, signal: "SIGKILL" });
      }
    },
  };
}

/**
 * Starts a child in a worker of its own. Output goes to onStdout and onStderr
 * while it runs, or else it is in the result.
 */
export function spawnChild(command: string, args: string[], opts: SpawnChildOptions = {}): SpawnChildOperation {
  const requestId = _nextRequestId++;
  const { stdio = "pipe" } = opts;
  const inheritsStdin = (typeof stdio === "string" ? stdio : stdio[0]) === "inherit";

  const operation = new Promise<Awaited<SpawnChildOperation>>((resolve, reject) => {
    const kept = { stdout: "", stderr: "" };
    if (opts.onMessage) _ipcCallbacks.set(requestId, opts.onMessage);
    if (opts.onDisconnect) _ipcDisconnectCallbacks.set(requestId, opts.onDisconnect);
    const ended = (): void => {
      _inheritStdinRequests.delete(requestId);
      _ipcCallbacks.delete(requestId);
      _ipcDisconnectCallbacks.delete(requestId);
    };
    _spawnCallbacks.set(requestId, ({ pid, error, code }) => {
      if (error) {
        ended();
        reject(Object.assign(new Error(error), code ? { code } : {}));
        return;
      }
      _childOutputCallbacks.set(requestId, (stream, data) => {
        const show = stream === "stdout" ? opts.onStdout : opts.onStderr;
        if (show) show(data);
        else kept[stream as "stdout" | "stderr"] += data;
      });
      _childExitCallbacks.set(requestId, ({ exitCode, signal }) => {
        ended();
        resolve({ pid, exitCode, signal, ...kept });
      });
    });

    // input typed before this child started goes with the request
    const early = opts.input !== undefined
      ? { data: opts.input ? [opts.input] : [], ended: true }
      : inheritsStdin && _shellMod ? _shellMod.takeStdinBacklog() : { data: [], ended: false };
    if (inheritsStdin) _inheritStdinRequests.add(requestId);
    const { pid, parentPid, execArgv, argv0, background, detached, ipc, files } = opts;
    post({
      type: "spawn-request",
      requestId,
      command,
      args,
      cwd: opts.cwd || _cwd,
      env: opts.env || _env,
      shell: _shellOptions,
      stdio,
      ...(early.data.length ? { stdin: early.data } : {}),
      ...(early.ended ? { stdinEnded: true } : {}),
      pid,
      parentPid,
      execArgv,
      argv0,
      background,
      detached,
      ipc,
      files,
    });
  });
  return Object.assign(operation, {
    kill(signal = "SIGTERM"): boolean {
      post({ type: "child-signal", requestId, signal });
      return true;
    },
    writeStdin: (data: string) => post({ type: "child-stdin", requestId, data }),
    endStdin: () => post({ type: "child-stdin", requestId, data: "", end: true }),
    send: (data: unknown) => post({ type: "ipc-message", targetRequestId: requestId, data }),
    disconnect: () => post({ type: "ipc-disconnect", targetRequestId: requestId }),
  });
}
