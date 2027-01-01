// main-thread process lifecycle manager
// spawns Web Worker processes, routes I/O, syncs VFS, tracks process tree

import { EventEmitter } from "../polyfills/events.js";
import type { MemoryVolume } from "../memory-volume.js";
import { CDN_WA_SQLITE_WASM } from "../constants/cdn-urls.js";
import { isInternalVfsPath } from "../constants/internal-vfs-paths.js";
import { precompileWasm } from "../helpers/wasm-cache.js";
import {
  getSharedEsbuildModule,
  prefetchSharedEsbuildModule,
} from "../helpers/esbuild-wasm-module.js";
import { WASM_CACHE_PATH, WASM_SAB_HEADER_BYTES, WASM_SAB_MAX_BYTES } from "../polyfills/sqlite.js";
import { ProcessHandle } from "./process-handle.js";
import { buildFileSystemBridge } from "../polyfills/fs.js";
import { handleFsProxy } from "../helpers/napi-wasm-worker.js";
import { getSharedTransformStore, type TransformEntry } from "./transform-store.js";
import { isRecoverableWasmPath, isWasmResolverProbe, prefetchWasmFromCdn } from "../helpers/wasm-cdn.js";
import type {
  SpawnConfig,
  ProcessInfo,
  MainToWorker_Init,
  VFSBinarySnapshot,
  WorkerToMain_SpawnRequest,
  WorkerToMain_VFSMeta,
  WorkerToMain_ForkRequest,
  WorkerToMain_WorkerThreadRequest,
  WorkerToMain_WasiWorkerRequest,
  WorkerToMain_WasiWorkerTerminate,
  WorkerToMain_SpawnSync,
  WorkerToMain_HttpResponse,
  WorkerToMain_HttpClientRequest,
  WorkerToMain_SqlitePreload,
  WorkerToMain_PackSave,
} from "./worker-protocol.js";
import type { ShellOptions } from "../shell/shell-options.js";
import type { VFSBridge } from "./vfs-bridge.js";
import { getRuntimeHost } from "../host/runtime-host.js";
import { getFetchPolicy } from "../cross-origin.js";
import type { HostWorker } from "../host/types.js";
import { SyncResultWriter, SYNC_STATUS_ERROR } from "./sync-channel.js";
import type { PerformanceTracker } from "../performance-tracker.js";
import type { NodepodProfilerImpl } from "../profiling/profiler.js";

// A child's environment as node builds it: entries whose value is undefined
// are dropped and the rest become strings. process.env here is a plain
// object, so `process.env.X = undefined` (next dev does this) leaves an
// undefined value that a child's shell can't handle.
function childEnv(env: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

const MAX_PROCESS_DEPTH = 10;
const MAX_PROCESSES = 50;

// lean spawn mode: dirs excluded from spawn snapshots at any depth, hydrated
// lazily by the worker. Mirrors the SDK's shallow-snapshot exclude set.
const LEAN_EXCLUDE_DIR_NAMES = ["node_modules", ".npm", ".cache"];

function revokeHostWorkerUrl(url: string | null | undefined): void {
  if (!url) return;
  try {
    getRuntimeHost().revokeObjectUrl?.(url);
  } catch {
    /* ignore */
  }
}

interface WasiBrokerChild {
  worker: HostWorker;
  url: string;
  readyTimer: ReturnType<typeof setTimeout>;
}

interface WasiBrokerRoot extends WasiBrokerChild {
  parentPid: number;
  requestId: number;
  source: string;
  ipcListener: (msg: any) => void;
  loadMessage: any | null;
  children: Map<number, WasiBrokerChild>;
}

// fs proxy calls that read file content (the rest only need metadata)
// commands that start JavaScript tooling (directly, or via a shell's -c)
const JS_TOOL_COMMAND_RE = /(?:^|[\s/;&|(])(?:node|npx|npm|pnpm|pnpx|yarn|bun|bunx|tsx|vite|vitest)(?:$|[\s;&|)])/;
function runsJsTool(command: string, args?: string[]): boolean {
  return JS_TOOL_COMMAND_RE.test(command) || (!!args && args.length > 0 && JS_TOOL_COMMAND_RE.test(args.join(" ")));
}

const PAGE_IN_FS_OPS = new Set(["readFileSync", "readFile", "openSync", "copyFileSync", "openAsBlob"]);

export class ProcessManager extends EventEmitter {
  private _processes = new Map<number, ProcessHandle>();
  private _nextPid = 100;
  private _volume: MemoryVolume;
  private _performance: PerformanceTracker | null;
  private _profiler: NodepodProfilerImpl | null;
  private _vfsBridge: VFSBridge | null = null;
  private _syncBuffer: SharedArrayBuffer | null = null;
  private _processPorts = new Map<number, MessagePort[]>();
  private _wasiWorkers = new Map<string, WasiBrokerRoot>();
  private _nextWasiTid = 0x40000000;

  // port → owning pid
  private _serverPorts = new Map<number, number>();
  // parent pid → child pids, used for exit deferral
  private _childPids = new Map<number, Set<number>>();
  // pids of children that inherit their parent's stdin. stdin-forward only
  // routes to pids in this set. stdio:'pipe' kids get their own isolated stdin.
  private _inheritStdinChildren = new Set<number>();
  // pids of children whose stdout is their parent's terminal: they start at
  // the parent's size and get its resizes, like processes sharing a tty
  private _ttyChildren = new Set<number>();
  // children started by a shell's background job (`cmd &`); Ctrl-C's SIGINT skips them
  private _backgroundChildren = new Set<number>();
  // spawnSync/execSync results bigger than one sync slot, by slot handle
  private _syncWriters = new Map<number, { pid: number; writer: SyncResultWriter }>();
  private _httpCallbacks = new Map<
    number,
    { pid: number; fn: (resp: WorkerToMain_HttpResponse) => void }
  >();
  private _nextHttpRequestId = 1;
  private static readonly HTTP_REQUEST_TIMEOUT_MS = 300_000;

  constructor(
    volume: MemoryVolume,
    performanceTracker: PerformanceTracker | null = null,
    profiler: NodepodProfilerImpl | null = null,
  ) {
    super();
    this._volume = volume;
    // index of persisted transform packs, ready before the first spawn needs it
    void getSharedTransformStore().loadIndex();
    // bulk mounts (package cache restores) fire no watchers: running
    // processes that already listed those directories must list them again
    volume.onSilentMount((paths) => this._relistInWorkers(paths));
    this._performance = performanceTracker;
    this._profiler = profiler;
  }

  setVFSBridge(bridge: VFSBridge): void {
    this._vfsBridge = bridge;
  }

  setSyncBuffer(buf: SharedArrayBuffer): void {
    this._syncBuffer = buf;
  }

  // saves an install's package pack from this thread's volume (the owner
  // of the snapshot cache sets it); processes then leave that to it
  private _packSaver: ((key: string) => void) | null = null;

  setPackSaver(saver: ((key: string) => void) | null): void {
    this._packSaver = saver;
  }

  // "lean" spawns exclude node_modules etc. from snapshots; workers hydrate
  // lazily over a sync fs proxy (needs SAB). Default "lean" — flip via the
  // NodepodOptions.spawnSnapshot option.
  private _spawnSnapshotMode: "full" | "lean" = "lean";
  private _warnedLeanUnavailable = false;

  setSpawnSnapshotMode(mode: "full" | "lean"): void {
    this._spawnSnapshotMode = mode;
  }

  spawn(config: {
    command: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    shell?: ShellOptions;
    parentPid?: number;
  }): ProcessHandle {
    const stopSpawn = this._performance?.start("process.ready");
    const spawnSpan = this._profiler?.begin("process.spawn", {
      category: "processes",
      metadata: { command: config.command },
    }) ?? null;
    if (this._processes.size >= MAX_PROCESSES) {
      throw new Error(`Process limit exceeded (max ${MAX_PROCESSES})`);
    }

    if (config.parentPid !== undefined) {
      let depth = 0;
      let pid: number | undefined = config.parentPid;
      while (pid !== undefined && depth < MAX_PROCESS_DEPTH) {
        const parent = this._processes.get(pid);
        pid = parent?.parentPid;
        depth++;
      }
      if (depth >= MAX_PROCESS_DEPTH) {
        throw new Error(`Process tree depth limit exceeded (max ${MAX_PROCESS_DEPTH})`);
      }
    }

    const pid = this._nextPid++;

    // a JS tool starting where esbuild is installed: start compiling the
    // shared wasm module now so it is ready by the time the new process
    // first calls into esbuild
    if (runsJsTool(config.command, config.args) && this._hasInstalledEsbuild(config.cwd ?? "/")) {
      prefetchSharedEsbuildModule();
    }

    // lean mode needs SAB in the worker (Atomics.wait for the lazy fs proxy)
    let lean = this._spawnSnapshotMode === "lean";
    if (lean && (typeof SharedArrayBuffer === "undefined" || !this._syncBuffer)) {
      if (!this._warnedLeanUnavailable) {
        this._warnedLeanUnavailable = true;
        console.warn(
          "[nodepod] spawnSnapshot 'lean' requires SharedArrayBuffer (COOP/COEP); falling back to full snapshots",
        );
      }
      lean = false;
    }

    const stopSnapshot = this._performance?.start("process.snapshot");
    const snapshotSpan = this._profiler?.begin("snapshots.create", {
      category: "snapshots",
      metadata: { mode: lean ? "lean" : "full" },
    }) ?? null;
    const snapshot = this._vfsBridge
      ? this._vfsBridge.createSnapshot(
          lean ? { excludeDirNames: LEAN_EXCLUDE_DIR_NAMES } : undefined,
        )
      : this._createEmptySnapshot();
    stopSnapshot?.();
    this._profiler?.end(snapshotSpan);

    const spawnConfig: SpawnConfig = {
      command: config.command,
      args: config.args ?? [],
      cwd: config.cwd ?? "/",
      env: childEnv(config.env),
      shell: config.shell,
      snapshot,
      syncBuffer: this._syncBuffer ?? undefined,
      parentPid: config.parentPid,
    };

    const stopWorker = this._performance?.start("process.workerConstruct");
    const workerSpan = this._profiler?.begin("process.workerConstruct", {
      category: "workers",
    }) ?? null;
    const worker = this._createWorker();
    stopWorker?.();
    this._profiler?.end(workerSpan);
    if (worker.__nodepodDirect) {
      this._performance?.increment("process.directWorkers");
    } else {
      this._performance?.increment("process.embeddedWorkers");
    }
    const directWorker = Boolean(worker.__nodepodDirect);
    const handle = new ProcessHandle(worker, spawnConfig, directWorker ? () => {
      this._performance?.increment("process.workerFallbacks");
      return this._createEmbeddedWorker();
    } : undefined);
    handle.on("ready", () => {
      stopSpawn?.();
      this._profiler?.end(spawnSpan);
      this._profiler?.count("process.ready");
    });
    handle.on("worker-error", () => {
      stopSpawn?.();
      this._profiler?.end(spawnSpan);
      this._profiler?.count("process.workerErrors");
    });
    handle.on("exit", () => {
      stopSpawn?.();
      this._profiler?.end(spawnSpan);
      this._profiler?.count("process.exits");
    });
    this._profiler?.count("process.starts");
    handle._setPid(pid);

    this._processes.set(pid, handle);
    this._wireHandleEvents(handle);

    const transferPorts: MessagePort[] = [];
    const ownedPorts: MessagePort[] = [];

    // lean mode: dedicated fs proxy channel for the worker's own lazy reads
    let lazyFsPort: MessagePort | undefined;
    if (lean && snapshot.lazyDirNames) {
      const lazyBridge = buildFileSystemBridge(this._volume, () => "/");
      const lazyCh = new MessageChannel();
      lazyCh.port1.onmessage = (e: MessageEvent) => {
        const data = e.data;
        if (!data || typeof data !== "object") return;
        if (data.__fs__) {
          this._handleFsProxyWithRecovery(data.__fs__, lazyBridge);
        } else if (data.__tc__) {
          void this._answerTransformPack(data.__tc__);
        } else if (data.__tcput__) {
          const put = data.__tcput__ as { scope: string; text?: string; entries?: TransformEntry[] };
          const batch = put.text ?? put.entries;
          if (batch) getSharedTransformStore().put(put.scope, batch);
        }
      };
      lazyCh.port1.start();
      ownedPorts.push(lazyCh.port1);
      transferPorts.push(lazyCh.port2);
      lazyFsPort = lazyCh.port2;
    }

    const initMsg: MainToWorker_Init = {
      type: "init",
      pid,
      cwd: spawnConfig.cwd,
      env: spawnConfig.env,
      shell: spawnConfig.shell,
      snapshot: spawnConfig.snapshot,
      syncBuffer: spawnConfig.syncBuffer,
      lazyFsPort,
      sqliteStartup: this._isDependencyManagementCommand(config.command, config.args ?? [])
        ? "bytes"
        : "lazy",
      // null: the index isn't read yet, so the worker asks for every pack
      transformScopes: lazyFsPort
        ? getSharedTransformStore().indexLoaded
          ? getSharedTransformStore().knownScopes()
          : null
        : undefined,
      // paged-out package content would have to be read back first: the
      // process saves its packs itself then
      deferPackSave: !!this._packSaver && !this._volume.evictionEnabled,
      fetchPolicy: getFetchPolicy(),
    };
    this._processPorts.set(pid, ownedPorts);
    try {
      handle.init(initMsg, transferPorts);
    } catch (err) {
      this._cleanupProcessResources(pid);
      this._processes.delete(pid);
      try { worker.terminate(); } catch { /* ignore */ }
      throw err;
    }

    this.emit("spawn", pid, config.command, config.args);
    return handle;
  }

  private _hasInstalledEsbuild(cwd: string): boolean {
    let dir = cwd.replace(/\/+$/, "") || "/";
    for (let depth = 0; depth < 8; depth++) {
      const base = dir === "/" ? "" : dir;
      try {
        if (this._volume.existsSync(`${base}/node_modules/esbuild/package.json`)) return true;
      } catch {
        /* ignore */
      }
      if (dir === "/") break;
      dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
    }
    return false;
  }

  private _isDependencyManagementCommand(command: string, args: string[]): boolean {
    const name = command.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
    const manager = name.replace(/\.(cmd|exe)$/, "");
    if (manager !== "npm" && manager !== "pnpm" && manager !== "yarn" && manager !== "bun") {
      return false;
    }
    const subcommand = args.find((arg) => !arg.startsWith("-"))?.toLowerCase();
    return subcommand === undefined
      || subcommand === "install"
      || subcommand === "i"
      || subcommand === "ci"
      || subcommand === "add"
      || subcommand === "remove"
      || subcommand === "uninstall"
      || subcommand === "update"
      || subcommand === "up";
  }


  getProcess(pid: number): ProcessHandle | undefined {
    return this._processes.get(pid);
  }

  listProcesses(): ProcessInfo[] {
    const result: ProcessInfo[] = [];
    for (const [pid, handle] of this._processes) {
      result.push({
        pid,
        command: handle.command,
        args: handle.args,
        state: handle.state,
        exitCode: handle.exitCode,
        parentPid: handle.parentPid,
      });
    }
    return result;
  }

  // kills process and all descendants recursively, cleans up server ports
  kill(pid: number, signal: string = "SIGTERM"): boolean {
    const handle = this._processes.get(pid);
    if (!handle) return false;
    this._killWithFallback(handle, signal);
    this._killDescendants(pid, signal);
    this._cleanupServerPorts(pid);
    return true;
  }

  private _killWithFallback(handle: ProcessHandle, signal: string): void {
    handle.kill(signal);
    if (signal === "SIGKILL" || signal === "SIGSTOP" || signal === "SIGCONT") return;
    setTimeout(() => {
      if (handle.state !== "exited") handle.kill("SIGKILL");
    }, 250);
  }

  private _cleanupServerPorts(pid: number): void {
    for (const [port, ownerPid] of this._serverPorts) {
      if (ownerPid === pid) {
        this._serverPorts.delete(port);
        this.emit("server-close", pid, port);
      }
    }
    const children = this._childPids.get(pid);
    if (children) {
      for (const childPid of children) {
        this._cleanupServerPorts(childPid);
      }
    }
  }

  private _killDescendants(pid: number, signal: string, foregroundOnly = false): void {
    const children = this._childPids.get(pid);
    if (!children) return;
    for (const childPid of children) {
      // as in a terminal, Ctrl-C reaches the foreground job, not background ones
      if (foregroundOnly && this._backgroundChildren.has(childPid)) continue;
      const childHandle = this._processes.get(childPid);
      if (childHandle && childHandle.state !== "exited") {
        this._killWithFallback(childHandle, signal);
        // stop stale output from dying workers leaking into the terminal
        childHandle.removeAllListeners("stdout");
        childHandle.removeAllListeners("stderr");
      }
      this._killDescendants(childPid, signal, foregroundOnly);
    }
  }

  teardown(): void {
    for (const [pid, handle] of this._processes) {
      try { handle.kill("SIGKILL"); } catch {
        /* ignore */
      }
    }
    for (const pid of [...this._processes.keys()]) {
      this._cleanupProcessResources(pid);
    }
    this._processes.clear();
    this._serverPorts.clear();
    this._childPids.clear();
    this._inheritStdinChildren.clear();
    this._ttyChildren.clear();
    this._backgroundChildren.clear();
    for (const [requestId, entry] of this._httpCallbacks) {
      entry.fn({
        type: "http-response",
        requestId,
        statusCode: 503,
        statusMessage: "Nodepod Teardown",
        headers: {},
        body: "Nodepod was torn down",
      } as WorkerToMain_HttpResponse);
    }
    this._httpCallbacks.clear();
  }

  private _cleanupProcessResources(pid: number): void {
    const ports = this._processPorts.get(pid);
    if (ports) {
      for (const port of ports) {
        try { port.onmessage = null; port.close(); } catch { /* ignore */ }
      }
      this._processPorts.delete(pid);
    }
    this._inheritStdinChildren.delete(pid);
    this._ttyChildren.delete(pid);
    this._backgroundChildren.delete(pid);
    this._childPids.delete(pid);
    for (const children of this._childPids.values()) children.delete(pid);
    for (const [key, owned] of this._wasiWorkers) {
      if (owned.parentPid !== pid) continue;
      try { owned.worker.terminate(); } catch { /* ignore */ }
      revokeHostWorkerUrl(owned.url);
      clearTimeout(owned.readyTimer);
      for (const child of owned.children.values()) {
        clearTimeout(child.readyTimer);
        try { child.worker.terminate(); } catch { /* ignore */ }
        revokeHostWorkerUrl(child.url);
      }
      owned.children.clear();
      const parent = this._processes.get(pid);
      parent?.removeListener("ipc-message", owned.ipcListener);
      this._wasiWorkers.delete(key);
    }
  }

  private _wasiWorkerKey(pid: number, requestId: number): string {
    return `${pid}:${requestId}`;
  }

  private _finishWasiWorker(parent: ProcessHandle, requestId: number, exitCode: number): void {
    const key = this._wasiWorkerKey(parent.pid, requestId);
    const owned = this._wasiWorkers.get(key);
    if (!owned) return;
    this._wasiWorkers.delete(key);
    parent.removeListener("ipc-message", owned.ipcListener);
    clearTimeout(owned.readyTimer);
    try { owned.worker.terminate(); } catch { /* ignore */ }
    revokeHostWorkerUrl(owned.url);
    for (const child of owned.children.values()) {
      clearTimeout(child.readyTimer);
      try { child.worker.terminate(); } catch { /* ignore */ }
      revokeHostWorkerUrl(child.url);
    }
    owned.children.clear();
    if (!parent.workerExited) {
      parent.postMessage({
        type: "child-exit",
        requestId,
        exitCode,
        stdout: "",
        stderr: "",
      });
    }
  }

  get processCount(): number {
    return this._processes.size;
  }

  registerServerPort(port: number, pid: number): void {
    this._serverPorts.set(port, pid);
  }

  unregisterServerPort(port: number): void {
    this._serverPorts.delete(port);
  }

  getServerPorts(): number[] {
    return [...this._serverPorts.keys()];
  }

  // send HTTP request to the worker that owns the port
  dispatchHttpRequest(
    port: number,
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string | ArrayBuffer | null,
  ): Promise<{ statusCode: number; statusMessage: string; headers: Record<string, string | string[]>; body: string | ArrayBuffer }> {
    const pid = this._serverPorts.get(port);
    if (pid === undefined) {
      return Promise.resolve({
        statusCode: 503,
        statusMessage: "Service Unavailable",
        headers: { "Content-Type": "text/plain" },
        body: `No server on port ${port}`,
      });
    }

    const handle = this._processes.get(pid);
    if (!handle || handle.state === "exited") {
      this._serverPorts.delete(port);
      return Promise.resolve({
        statusCode: 503,
        statusMessage: "Service Unavailable",
        headers: { "Content-Type": "text/plain" },
        body: `Server process exited (pid ${pid})`,
      });
    }

    const requestId = this._nextHttpRequestId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._httpCallbacks.delete(requestId);
        resolve({
          statusCode: 504,
          statusMessage: "Gateway Timeout",
          headers: { "Content-Type": "text/plain" },
          body: `No response from server on port ${port}`,
        });
      }, ProcessManager.HTTP_REQUEST_TIMEOUT_MS);

      this._httpCallbacks.set(requestId, {
        pid,
        fn: (resp) => {
          clearTimeout(timer);
          this._httpCallbacks.delete(requestId);
          resolve({
            statusCode: resp.statusCode,
            statusMessage: resp.statusMessage,
            headers: resp.headers,
            body: resp.body,
          });
        },
      });

      handle.postMessage(
        {
          type: "http-request",
          requestId,
          port,
          method,
          path,
          headers,
          body: body ?? null,
        },
        body instanceof ArrayBuffer ? [body] : undefined,
      );
    });
  }

  private _handleWorkerHttpClientRequest(
    clientHandle: ProcessHandle,
    msg: WorkerToMain_HttpClientRequest,
  ): void {
    const ownerPid = this._serverPorts.get(msg.port);
    const owner = ownerPid === undefined ? undefined : this._processes.get(ownerPid);
    if (!owner || owner.state === "exited") {
      if (ownerPid !== undefined) this._serverPorts.delete(msg.port);
      clientHandle.postMessage({
        type: "http-client-response",
        requestId: msg.requestId,
        statusCode: 0,
        statusMessage: "",
        headers: {},
        body: "",
        connectionRefused: true,
      });
      return;
    }
    this.dispatchHttpRequest(
      msg.port,
      msg.method,
      msg.path,
      msg.headers,
      msg.body ?? null,
    )
      .then((resp) => {
        let bodyVal: string | ArrayBuffer = "";
        const transferList: Transferable[] = [];
        if (resp.body instanceof ArrayBuffer) {
          bodyVal = resp.body;
          transferList.push(resp.body);
        } else if (typeof resp.body === "string") {
          bodyVal = resp.body;
        }
        clientHandle.postMessage(
          {
            type: "http-client-response",
            requestId: msg.requestId,
            statusCode: resp.statusCode,
            statusMessage: resp.statusMessage,
            headers: resp.headers,
            body: bodyVal,
          },
          transferList,
        );
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        clientHandle.postMessage({
          type: "http-client-response",
          requestId: msg.requestId,
          statusCode: 502,
          statusMessage: "Bad Gateway",
          headers: { "Content-Type": "text/plain" },
          body: message,
        });
      });
  }

  // returns owning pid, or -1 if no server found
  dispatchWsUpgrade(
    port: number,
    uid: string,
    path: string,
    headers: Record<string, string>,
  ): number {
    const pid = this._serverPorts.get(port);
    if (pid === undefined) {
      return -1;
    }

    const handle = this._processes.get(pid);
    if (!handle || handle.state === "exited") {
      this._serverPorts.delete(port);
      return -1;
    }

    handle.postMessage({ type: "ws-upgrade", uid, port, path, headers });
    return pid;
  }

  dispatchWsData(pid: number, uid: string, frame: number[]): void {
    const handle = this._processes.get(pid);
    if (!handle || handle.state === "exited") return;
    handle.postMessage({ type: "ws-data", uid, frame });
  }

  dispatchWsClose(pid: number, uid: string, code: number): void {
    const handle = this._processes.get(pid);
    if (!handle || handle.state === "exited") return;
    handle.postMessage({ type: "ws-close", uid, code });
  }

  /**
   * Try to load the worker bundle from a same-origin asset
   * (dist/__worker__.js) so spawns don't need the embedded string copy.
   * Fire-and-forget from boot; until (and unless) it resolves, spawns use
   * the embedded bundle. Explicit `workerUrl` wins over auto-detection.
   */
  static probeExternalWorkerBundle(workerUrl?: string): Promise<void> {
    const host = getRuntimeHost();
    if (!host.probeProcessWorkerUrl) return Promise.resolve();
    return host.probeProcessWorkerUrl(workerUrl).then(() => undefined);
  }

  static disposeGlobalResources(): void {
    getRuntimeHost().disposeGlobalResources?.();
  }

  private _createWasiBootstrap(name: string): { worker: HostWorker; url: string } {
    const bootstrap = `self.onmessage = (event) => {
      if (!event.data || !event.data.__nodepod_wasi_init__) return;
      const init = event.data;
      globalThis.__nodepodWorkerData = init.workerData;
      self.onmessage = null;
      const ready = () => self.postMessage({ __nodepod_broker_ready__: true });
      const failed = (error) => self.postMessage({ __nodepod_worker_error__: String(error && error.stack || error) });
      try {
        (0, eval)(init.source);
        // set by an entry with a top-level await, which is still running
        const pending = globalThis.__nodepodWorkerReady;
        if (pending) pending.then(ready, failed);
        else ready();
      } catch (error) {
        failed(error);
      }
    };`;
    const worker = getRuntimeHost().createWorker({
      type: "source",
      source: bootstrap,
      name,
    });
    return { worker, url: worker.__nodepodRevokeUrl ?? "" };
  }

  // A worker is blocked (Atomics.wait) until the pack is written into its SAB;
  // reading a pack that isn't in memory yet goes to IndexedDB first.
  private async _answerTransformPack(
    request: { sab: Int32Array; type: string; payload: any[]; requestId?: number },
  ): Promise<void> {
    let text = "[]";
    try {
      text = await getSharedTransformStore().packText(String(request.payload?.[0] ?? ""));
    } catch {
      /* answer with an empty pack */
    }
    handleFsProxy(request, { transformPack: () => text });
  }

  private _handleFsProxyWithRecovery(
    request: { sab: Int32Array; type: string; payload: any[]; requestId?: number },
    bridge: ReturnType<typeof buildFileSystemBridge>,
    pagedIn = false,
  ): void {
    const path = request.payload?.[0];
    // paged-out package content: read it back in, then answer. the worker
    // is blocked on Atomics.wait meanwhile; handleFsProxy re-checks the
    // request sequence, so a reply after the worker gave up is dropped
    if (
      !pagedIn &&
      typeof path === "string" &&
      PAGE_IN_FS_OPS.has(request.type) &&
      this._volume.isPagedOut(path)
    ) {
      void this._volume
        .ensureResident(path)
        .catch((e) => console.warn(`[ProcessManager] paging in "${path}" failed:`, e))
        .then(() => this._handleFsProxyWithRecovery(request, bridge, true));
      return;
    }
    const canRecover = (request.type === "statSync" || request.type === "readFileSync")
      && isRecoverableWasmPath(path)
      && !this._volume.existsSync(path)
      && !isWasmResolverProbe(this._volume, path);
    if (!canRecover) {
      handleFsProxy(request, bridge);
      return;
    }
    void prefetchWasmFromCdn(this._volume, path).finally(() => {
      handleFsProxy(request, bridge);
    });
  }

  private _notifyDelegatedThread(root: WasiBrokerRoot, errorOrTid: number, error: boolean, value: number): void {
    const memory = root.loadMessage?.__emnapi__?.payload?.wasmMemory as WebAssembly.Memory | undefined;
    if (!memory || !(memory.buffer instanceof SharedArrayBuffer)) return;
    const result = new Int32Array(memory.buffer, errorOrTid, 2);
    Atomics.store(result, 0, error ? 1 : 0);
    Atomics.store(result, 1, value);
    Atomics.notify(result, 1);
  }

  private _spawnDelegatedWasiThread(
    root: WasiBrokerRoot,
    fsBridge: ReturnType<typeof buildFileSystemBridge>,
    payload: { startArg: number; errorOrTid: number },
  ): void {
    if (!root.loadMessage) {
      this._notifyDelegatedThread(root, payload.errorOrTid, true, 6);
      return;
    }
    const tid = this._nextWasiTid++;
    let child: WasiBrokerChild | null = null;
    const fail = (): void => {
      this._notifyDelegatedThread(root, payload.errorOrTid, true, 6);
      if (!child) return;
      clearTimeout(child.readyTimer);
      try { child.worker.terminate(); } catch { /* ignore */ }
      try {
        if (child.url) getRuntimeHost().revokeObjectUrl?.(child.url);
      } catch { /* ignore */ }
      root.children.delete(tid);
    };
    try {
      const created = this._createWasiBootstrap(`napi-wasi-thread-${tid}`);
      const readyTimer = setTimeout(fail, 30_000);
      child = { ...created, readyTimer };
      root.children.set(tid, child);
      created.worker.onmessage = (event) => {
        const data = event.data as any;
        if (data && typeof data === "object" && data.__fs__) {
          this._handleFsProxyWithRecovery(data.__fs__, fsBridge);
          return;
        }
        if (data?.__nodepod_worker_error__) {
          fail();
          return;
        }
        if (data?.__nodepod_broker_ready__) {
          clearTimeout(readyTimer);
          created.worker.postMessage(root.loadMessage);
          return;
        }
        const emnapi = data?.__emnapi__;
        if (emnapi?.type === "loaded") {
          created.worker.postMessage({
            __emnapi__: {
              type: "start",
              payload: { tid, arg: payload.startArg },
            },
          });
          this._notifyDelegatedThread(root, payload.errorOrTid, false, tid);
          return;
        }
        if (emnapi?.type === "spawn-thread") {
          this._spawnDelegatedWasiThread(root, fsBridge, emnapi.payload);
          return;
        }
        if (emnapi?.type === "cleanup-thread") {
          clearTimeout(readyTimer);
          try { created.worker.terminate(); } catch { /* ignore */ }
          revokeHostWorkerUrl(created.url);
          root.children.delete(tid);
        }
      };
      created.worker.onerror = fail;
      created.worker.postMessage({
        __nodepod_wasi_init__: true,
        source: root.source,
        workerData: null,
      });
    } catch {
      fail();
    }
  }

  resourceStats(): { processes: number; workers: number; messagePorts: number; pendingHttp: number } {
    let messagePorts = 0;
    for (const ports of this._processPorts.values()) messagePorts += ports.length;
    let wasiWorkers = 0;
    for (const root of this._wasiWorkers.values()) wasiWorkers += 1 + root.children.size;
    return {
      processes: this._processes.size,
      workers: this._processes.size + wasiWorkers,
      messagePorts,
      pendingHttp: this._httpCallbacks.size,
    };
  }

  // called before the child is told to run, so its first read of
  // process.stdout.columns is the real terminal width
  private _shareTerminal(parent: ProcessHandle, child: ProcessHandle): void {
    this._ttyChildren.add(child.pid);
    const size = parent.terminalSize;
    if (size) child.resize(size.cols, size.rows);
  }

  private _createWorker(): HostWorker {
    return getRuntimeHost().createWorker({ type: "process" });
  }

  private _createEmbeddedWorker(): HostWorker {
    return getRuntimeHost().createWorker({ type: "process", embedded: true });
  }

  private _wireHandleEvents(handle: ProcessHandle): void {
    // forward signals to all descendants, works whether parent is running or exited
    handle.on("signal", (signal: string) => {
      this._killDescendants(handle.pid, signal, signal === "SIGINT");
    });

    // forward stdin to children even when parent is blocked on Atomics.wait.
    // only routes to stdio:'inherit' children; stdio:'pipe' kids are isolated.
    handle.on("stdin-forward", (data: string, reached?: { children: number }) => {
      const children = this._childPids.get(handle.pid);
      if (children) {
        for (const childPid of children) {
          if (!this._inheritStdinChildren.has(childPid)) continue;
          const childHandle = this._processes.get(childPid);
          if (childHandle && childHandle.state !== "exited") {
            childHandle.sendStdin(data);
            if (reached) reached.children++;
          }
        }
      }
    });

    handle.on("stdin-end-forward", (reached?: { children: number }) => {
      for (const childPid of this._childPids.get(handle.pid) ?? []) {
        if (!this._inheritStdinChildren.has(childPid)) continue;
        const childHandle = this._processes.get(childPid);
        if (childHandle && childHandle.state !== "exited") {
          childHandle.endStdin();
          if (reached) reached.children++;
        }
      }
    });

    handle.on("resize", (cols: number, rows: number) => {
      const children = this._childPids.get(handle.pid);
      if (!children) return;
      for (const childPid of children) {
        if (!this._ttyChildren.has(childPid)) continue;
        const childHandle = this._processes.get(childPid);
        if (childHandle && childHandle.state !== "exited") {
          childHandle.resize(cols, rows);
        }
      }
    });

    handle.on("exit", (exitCode: number) => {
      for (const [port, pid] of this._serverPorts) {
        if (pid === handle.pid) {
          this._serverPorts.delete(port);
          this.emit("server-close", handle.pid, port);
        }
      }
      // drain pending HTTP callbacks for this worker so they don't leak
      for (const [reqId, entry] of this._httpCallbacks) {
        if (entry.pid !== handle.pid) continue;
        entry.fn({
          type: "http-response",
          requestId: reqId,
          statusCode: 503,
          statusMessage: "Worker Exited",
          headers: {},
          body: "Worker process exited before completing the request",
        } as WorkerToMain_HttpResponse);
      }
      this.emit("exit", handle.pid, exitCode);
      // delayed so event handlers finish first
      setTimeout(() => {
        this._cleanupProcessResources(handle.pid);
        this._processes.delete(handle.pid);
      }, 100);
    });

    handle.on("vfs-write", (path: string, content: ArrayBuffer, isDirectory: boolean) => {
      if (this._vfsBridge) {
        if (isDirectory) {
          this._vfsBridge.handleWorkerMkdir(path);
        } else {
          this._vfsBridge.handleWorkerWrite(path, new Uint8Array(content));
        }
        if (!isInternalVfsPath(path)) {
          this._vfsBridge.broadcastChange(path, content, isDirectory, handle.pid);
        }
      }
    });

    handle.on("vfs-delete", (path: string) => {
      if (this._vfsBridge) {
        this._vfsBridge.handleWorkerDelete(path);
        if (!isInternalVfsPath(path)) {
          this._vfsBridge.broadcastChange(path, null, false, handle.pid);
        }
      }
    });

    handle.on("vfs-meta", (meta: WorkerToMain_VFSMeta) => {
      if (this._vfsBridge && !isInternalVfsPath(meta.path)) {
        this._vfsBridge.handleWorkerMeta(meta);
      }
    });

    handle.on("vfs-snapshot", (snapshot: VFSBinarySnapshot) => {
      if (!this._vfsBridge) return;
      this._vfsBridge.handleWorkerSnapshot(snapshot);
      for (const [pid, peer] of this._processes) {
        if (pid === handle.pid || peer.state === "exited") continue;
        const data = snapshot.data.slice(0);
        peer.postMessage({
          type: "vfs-snapshot",
          snapshot: { ...snapshot, data },
        }, [data]);
      }
    });

    handle.on("spawn-request", (msg: WorkerToMain_SpawnRequest) => {
      // Quote args that need it so spaces/metacharacters survive shell parsing.
      const quoteShell = (a: string) =>
        a === ""
          ? "''"
          : /^[a-zA-Z0-9_./:@%+=,-]+$/.test(a)
            ? a
            : `'${a.replace(/'/g, `'\\''`)}'`;
      const fullCmd = msg.args.length
        ? `${quoteShell(msg.command)} ${msg.args.map(quoteShell).join(" ")}`
        : quoteShell(msg.command);
      try {
        const childHandle = this.spawn({
          command: msg.command,
          args: msg.args,
          cwd: msg.cwd,
          env: childEnv(msg.env),
          shell: msg.shell,
          parentPid: handle.pid,
        });

        if (!this._childPids.has(handle.pid)) {
          this._childPids.set(handle.pid, new Set());
        }
        this._childPids.get(handle.pid)!.add(childHandle.pid);

        // remember stdio:inherit so stdin-forward routes parent's stdin here.
        // msg.stdio can be the legacy string or node's [stdin, stdout, stderr].
        const inheritsStdin = msg.stdio === "inherit"
          || (Array.isArray(msg.stdio) && msg.stdio[0] === "inherit");
        if (inheritsStdin) this._inheritStdinChildren.add(childHandle.pid);
        // input the parent held for its next reader (typed before this child
        // started), or a piped child's whole input
        for (const data of msg.stdin ?? []) childHandle.sendStdin(data);
        if (msg.stdinEnded) childHandle.endStdin();
        if (msg.stdio === "inherit" || (Array.isArray(msg.stdio) && msg.stdio[1] === "inherit")) {
          this._shareTerminal(handle, childHandle);
        }

        // defer parent exit/done until child finishes (e.g. create-vite -> vite dev).
        // A background job's child leaves the shell's line done, so the prompt returns.
        const holdsShellDone = !msg.background;
        if (msg.background) this._backgroundChildren.add(childHandle.pid);
        handle.holdExit();
        if (holdsShellDone) handle.holdShellDone();

        handle.postMessage({
          type: "spawn-result",
          requestId: msg.requestId,
          pid: childHandle.pid,
        });

        // A plain `node file.js` can go through direct execution. Invocations
        // beginning with Node flags (tsx uses --require and --import) must go
        // through the shell's node argv parser first so preload arguments are
        // not mistaken for the entry module.
        const isNodeBin = /(?:^|\/)node$/.test(msg.command);
        const isDirectNodeFile = isNodeBin
          && msg.args.length > 0
          && !msg.args[0].startsWith("-");
        // stdout read by the parent (the default) is a pipe; an inherited one
        // is whatever the parent's is
        const stdoutMode = Array.isArray(msg.stdio) ? msg.stdio[1] : msg.stdio;
        const stdoutIsTTY = stdoutMode === "inherit" && handle.stdoutIsTTY;
        const sendExec = () => {
          if (isDirectNodeFile) {
            childHandle.exec({
              type: "exec",
              filePath: msg.args[0],
              args: msg.args.slice(1),
              cwd: msg.cwd,
              env: childEnv(msg.env),
              isShell: false,
              stdoutIsTTY,
              execArgv: msg.execArgv,
            });
          } else {
            childHandle.exec({
              type: "exec",
              filePath: "",
              args: msg.args,
              cwd: msg.cwd,
              env: childEnv(msg.env),
              isShell: true,
              shellCommand: fullCmd,
              stdoutIsTTY,
            });
          }
        };

        if (childHandle.state === "running") {
          sendExec();
        } else {
          childHandle.on("ready", sendExec);
        }

        // relay child output — direct emit if parent is done, postMessage otherwise
        childHandle.on("stdout", (data: string) => {
          if (handle.workerExited || handle.shellCommandDone) {
            handle.emit("stdout", data);
          } else {
            handle.postMessage({
              type: "child-output",
              requestId: msg.requestId,
              stream: "stdout",
              data,
            });
          }
        });
        childHandle.on("stderr", (data: string) => {
          if (handle.workerExited || handle.shellCommandDone) {
            handle.emit("stderr", data);
          } else {
            handle.postMessage({
              type: "child-output",
              requestId: msg.requestId,
              stream: "stderr",
              data,
            });
          }
        });

        childHandle.on("stdin-raw-status", (isRaw: boolean) => {
          handle.emit("stdin-raw-status", isRaw);
        });

        const relayChildSignal = (signalMsg: { requestId: number; signal: string }) => {
          if (signalMsg.requestId !== msg.requestId || childHandle.state === "exited") return;
          this._killWithFallback(childHandle, signalMsg.signal);
        };
        handle.on("child-signal", relayChildSignal);

        // input the parent's worker received for this child before it was
        // started here, so stdin-forward could not reach it
        const relayStdinToChild = (stdinMsg: { requestId: number; data: string; end?: boolean }) => {
          if (stdinMsg.requestId !== msg.requestId || childHandle.state === "exited") return;
          if (stdinMsg.end) childHandle.endStdin();
          else childHandle.sendStdin(stdinMsg.data);
        };
        handle.on("child-stdin", relayStdinToChild);

        childHandle.on("exit", (exitCode: number) => {
          handle.removeListener("child-signal", relayChildSignal);
          handle.removeListener("child-stdin", relayStdinToChild);
          if (!handle.workerExited) {
            handle.postMessage({
              type: "child-exit",
              requestId: msg.requestId,
              exitCode,
              stdout: childHandle.stdout,
              stderr: childHandle.stderr,
            });
          }
          const children = this._childPids.get(handle.pid);
          if (children) {
            children.delete(childHandle.pid);
            if (children.size === 0) this._childPids.delete(handle.pid);
          }
          this._inheritStdinChildren.delete(childHandle.pid);
          this._ttyChildren.delete(childHandle.pid);
          handle.releaseExit();
          if (holdsShellDone) handle.releaseShellDone();
        });
      } catch (e) {
        handle.postMessage({
          type: "spawn-result",
          requestId: msg.requestId,
          pid: -1,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    });

    handle.on("fork-request", (msg: WorkerToMain_ForkRequest) => {
      try {
        let ipcDisconnected = handle.workerExited;
        const childHandle = this.spawn({
          command: "node",
          args: [msg.modulePath, ...msg.args],
          cwd: msg.cwd,
          env: childEnv(msg.env),
          parentPid: handle.pid,
        });

        if (!this._childPids.has(handle.pid)) {
          this._childPids.set(handle.pid, new Set());
        }
        this._childPids.get(handle.pid)!.add(childHandle.pid);
        handle.holdExit();
        handle.holdShellDone();

        handle.postMessage({
          type: "spawn-result",
          requestId: msg.requestId,
          pid: childHandle.pid,
        });

        const sendExec = () => {
          childHandle.exec({
            type: "exec",
            filePath: msg.modulePath,
            args: msg.args,
            cwd: msg.cwd,
            env: childEnv(msg.env),
            isShell: false,
            isFork: true,
            serialization: msg.serialization,
            execArgv: msg.execArgv,
          });
          // Keep EOF after exec, including a child still probing/initializing
          // when its owner finishes. A fallback worker cannot inherit messages
          // sent to the worker it replaced before initialization.
          if (ipcDisconnected || handle.workerExited) childHandle.postMessage({ type: "ipc-disconnect" });
        };

        if (childHandle.state === "running") {
          sendExec();
        } else {
          childHandle.on("ready", sendExec);
        }

        childHandle.on("stdout", (data: string) => {
          if (handle.workerExited || handle.shellCommandDone) {
            handle.emit("stdout", data);
          } else {
            handle.postMessage({
              type: "child-output",
              requestId: msg.requestId,
              stream: "stdout",
              data,
            });
          }
        });
        childHandle.on("stderr", (data: string) => {
          if (handle.workerExited || handle.shellCommandDone) {
            handle.emit("stderr", data);
          } else {
            handle.postMessage({
              type: "child-output",
              requestId: msg.requestId,
              stream: "stderr",
              data,
            });
          }
        });

        // IPC child → parent
        childHandle.on("ipc-message", (ipcMsg: any) => {
          const payload = ipcMsg?.data ?? ipcMsg;
          if (!handle.workerExited) {
            handle.postMessage({
              type: "ipc-message",
              targetRequestId: msg.requestId,
              data: payload,
            } as any);
          }
        });

        // IPC parent → child
        const relayIpcToChild = (ipcMsg: any) => {
          if (ipcMsg.targetRequestId === msg.requestId) {
            childHandle.postMessage({
              type: "ipc-message",
              data: ipcMsg.data,
            });
          }
        };
        handle.on("ipc-message", relayIpcToChild);

        const disconnectChild = () => {
          ipcDisconnected = true;
          if (childHandle.state === "running") childHandle.postMessage({ type: "ipc-disconnect" });
        };
        const relayDisconnect = (message: { targetRequestId?: number }) => {
          if (message.targetRequestId === msg.requestId) disconnectChild();
        };
        const notifyParentDisconnect = () => {
          if (!handle.workerExited) handle.postMessage({ type: "ipc-disconnect", targetRequestId: msg.requestId });
        };
        // A native fork's IPC pipe closes when its parent exits, including
        // unref'd worker pools. Preserve the child's own timers and other work.
        handle.on("worker-done", disconnectChild);
        handle.on("ipc-disconnect", relayDisconnect);
        childHandle.on("ipc-disconnect", notifyParentDisconnect);

        const relayStdinToChild = (
          stdinMsg: { requestId: number; data: string; end?: boolean },
        ) => {
          if (stdinMsg.requestId !== msg.requestId || childHandle.state === "exited") return;
          if (stdinMsg.end) childHandle.endStdin();
          else childHandle.sendStdin(stdinMsg.data);
        };
        handle.on("child-stdin", relayStdinToChild);

        const relayChildSignal = (signalMsg: { requestId: number; signal: string }) => {
          if (signalMsg.requestId === msg.requestId && childHandle.state !== "exited") {
            this._killWithFallback(childHandle, signalMsg.signal);
          }
        };
        handle.on("child-signal", relayChildSignal);

        childHandle.on("exit", (exitCode: number) => {
          handle.removeListener("ipc-message", relayIpcToChild);
          handle.removeListener("worker-done", disconnectChild);
          handle.removeListener("ipc-disconnect", relayDisconnect);
          childHandle.removeListener("ipc-disconnect", notifyParentDisconnect);
          handle.removeListener("child-stdin", relayStdinToChild);
          handle.removeListener("child-signal", relayChildSignal);
          if (!handle.workerExited) {
            handle.postMessage({
              type: "child-exit",
              requestId: msg.requestId,
              exitCode,
              stdout: childHandle.stdout,
              stderr: childHandle.stderr,
            });
          }
          const children = this._childPids.get(handle.pid);
          if (children) {
            children.delete(childHandle.pid);
            if (children.size === 0) this._childPids.delete(handle.pid);
          }
          this._inheritStdinChildren.delete(childHandle.pid);
          this._ttyChildren.delete(childHandle.pid);
          handle.releaseExit();
          handle.releaseShellDone();
        });
      } catch (e) {
        handle.postMessage({
          type: "spawn-result",
          requestId: msg.requestId,
          pid: -1,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    });

    handle.on("workerthread-request", (msg: WorkerToMain_WorkerThreadRequest) => {
      try {
        let modulePath = msg.modulePath;
        // eval mode — write code to a temp VFS file
        if (msg.isEval) {
          const evalPath = `/__wt_eval_${msg.threadId}__.js`;
          this._volume.writeFileSync(evalPath, msg.modulePath);
          modulePath = evalPath;
          if (this._vfsBridge) {
            const encoder = new TextEncoder();
            const content = encoder.encode(msg.modulePath).buffer as ArrayBuffer;
            this._vfsBridge.handleWorkerWrite(evalPath, new Uint8Array(content));
            this._vfsBridge.broadcastChange(evalPath, content, false, handle.pid);
          }
        }

        const childHandle = this.spawn({
          command: "node",
          args: [modulePath],
          cwd: msg.cwd,
          env: childEnv(msg.env),
          parentPid: handle.pid,
        });

        if (!this._childPids.has(handle.pid)) {
          this._childPids.set(handle.pid, new Set());
        }
        this._childPids.get(handle.pid)!.add(childHandle.pid);
        handle.holdExit();
        handle.holdShellDone();

        handle.postMessage({
          type: "spawn-result",
          requestId: msg.requestId,
          pid: childHandle.pid,
        });

        const sendExec = () => {
          childHandle.exec({
            type: "exec",
            filePath: modulePath,
            args: msg.args || [],
            cwd: msg.cwd,
            env: childEnv(msg.env),
            isShell: false,
            isFork: true,
            isWorkerThread: true,
            workerData: msg.workerData,
            threadId: msg.threadId,
            environmentData: msg.environmentData,
          });
        };

        if (childHandle.state === "running") {
          sendExec();
        } else {
          childHandle.on("ready", sendExec);
        }

        childHandle.on("stdout", (data: string) => {
          if (handle.workerExited || handle.shellCommandDone) {
            handle.emit("stdout", data);
          } else {
            handle.postMessage({
              type: "child-output",
              requestId: msg.requestId,
              stream: "stdout",
              data,
            });
          }
        });
        childHandle.on("stderr", (data: string) => {
          if (handle.workerExited || handle.shellCommandDone) {
            handle.emit("stderr", data);
          } else {
            handle.postMessage({
              type: "child-output",
              requestId: msg.requestId,
              stream: "stderr",
              data,
            });
          }
        });

        // transferred MessagePorts (tinypool's task ports) move on with
        // the message
        childHandle.on("ipc-message", (ipcMsg: any) => {
          const payload = ipcMsg?.data ?? ipcMsg;
          const ports: MessagePort[] = ipcMsg?.ports ?? [];
          if (!handle.workerExited) {
            handle.postMessage({
              type: "ipc-message",
              targetRequestId: msg.requestId,
              data: payload,
              ports,
            } as any, ports);
          }
        });

        handle.on("ipc-message", (ipcMsg: any) => {
          if (ipcMsg.targetRequestId === msg.requestId) {
            const ports: MessagePort[] = ipcMsg.ports ?? [];
            childHandle.postMessage({
              type: "ipc-message",
              data: ipcMsg.data,
              ports,
            }, ports);
          }
        });

        // node terminates a thread's workers when the thread exits (an
        // unref()'d worker still listening on parentPort included). the exit
        // of the owner is held for its children, so end the worker here.
        const endWithOwner = () => {
          if (childHandle.state !== "exited") this._killWithFallback(childHandle, "SIGTERM");
        };
        handle.on("worker-done", endWithOwner);

        // worker.terminate(): stops the thread even in a busy loop, with the
        // threads and processes it started (first, while they are still
        // listed). node reports a terminated thread's exit code as 1.
        let terminated = false;
        const terminateThread = (signalMsg: { requestId: number }) => {
          if (signalMsg.requestId !== msg.requestId || childHandle.state === "exited") return;
          terminated = true;
          this._killDescendants(childHandle.pid, "SIGKILL");
          this._cleanupServerPorts(childHandle.pid);
          childHandle.kill("SIGKILL");
        };
        handle.on("child-signal", terminateThread);

        childHandle.on("exit", (exitCode: number) => {
          handle.removeListener("worker-done", endWithOwner);
          handle.removeListener("child-signal", terminateThread);
          if (msg.isEval) {
            try {
              this._volume.unlinkSync(`/__wt_eval_${msg.threadId}__.js`);
            } catch {
              /* ignore */
            }
          }

          if (!handle.workerExited) {
            handle.postMessage({
              type: "child-exit",
              requestId: msg.requestId,
              exitCode: terminated ? 1 : exitCode,
              stdout: childHandle.stdout,
              stderr: childHandle.stderr,
            });
          }
          const children = this._childPids.get(handle.pid);
          if (children) {
            children.delete(childHandle.pid);
            if (children.size === 0) this._childPids.delete(handle.pid);
          }
          this._inheritStdinChildren.delete(childHandle.pid);
          this._ttyChildren.delete(childHandle.pid);
          handle.releaseExit();
          handle.releaseShellDone();
        });
      } catch (e) {
        handle.postMessage({
          type: "spawn-result",
          requestId: msg.requestId,
          pid: -1,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    });

    handle.on("wasiworker-request", (msg: WorkerToMain_WasiWorkerRequest) => {
      const key = this._wasiWorkerKey(handle.pid, msg.requestId);
      try {
        if (this._wasiWorkers.has(key)) throw new Error(`duplicate WASI worker request ${msg.requestId}`);
        const { worker, url } = this._createWasiBootstrap(msg.name);
        const fsBridge = buildFileSystemBridge(this._volume, () => "/");
        const earlyMessages: unknown[] = [];
        let ready = false;
        let owned: WasiBrokerRoot;
        const ipcListener = (ipcMsg: any): void => {
          if (ipcMsg.targetRequestId !== msg.requestId) return;
          if (ipcMsg.data?.__emnapi__?.type === "load") owned.loadMessage = ipcMsg.data;
          if (!ready) {
            earlyMessages.push(ipcMsg.data);
            return;
          }
          worker.postMessage(ipcMsg.data);
        };
        const readyTimer = setTimeout(() => {
          handle.postMessage({
            type: "ipc-message",
            targetRequestId: msg.requestId,
            data: { __nodepod_worker_error__: "WASI worker ready handshake timed out" },
          } as any);
          this._finishWasiWorker(handle, msg.requestId, 1);
        }, 30_000);
        owned = {
          worker,
          url,
          parentPid: handle.pid,
          requestId: msg.requestId,
          source: msg.source,
          ipcListener,
          readyTimer,
          loadMessage: null,
          children: new Map(),
        };
        this._wasiWorkers.set(key, owned);
        handle.on("ipc-message", ipcListener);
        worker.onmessage = (event) => {
          const data = event.data as any;
          if (data && typeof data === "object" && data.__fs__) {
            this._handleFsProxyWithRecovery(data.__fs__, fsBridge);
            return;
          }
          if (data && typeof data === "object" && data.__nodepod_worker_error__) {
            handle.postMessage({
              type: "ipc-message",
              targetRequestId: msg.requestId,
              data,
            } as any);
            this._finishWasiWorker(handle, msg.requestId, 1);
            return;
          }
          if (data && typeof data === "object" && data.__nodepod_broker_ready__) {
            ready = true;
            clearTimeout(readyTimer);
            for (const queued of earlyMessages.splice(0)) worker.postMessage(queued);
          }
          if (data?.__emnapi__?.type === "spawn-thread") {
            this._spawnDelegatedWasiThread(owned, fsBridge, data.__emnapi__.payload);
            return;
          }
          if (data && typeof data === "object" && data.__nodepod_worker_exit__ !== undefined) {
            this._finishWasiWorker(handle, msg.requestId, Number(data.__nodepod_worker_exit__) || 0);
            return;
          }
          handle.postMessage({ type: "ipc-message", targetRequestId: msg.requestId, data } as any);
        };
        worker.onerror = (event) => {
          handle.postMessage({
            type: "ipc-message",
            targetRequestId: msg.requestId,
            data: { __nodepod_worker_error__: event.message || "WASI worker error" },
          } as any);
          this._finishWasiWorker(handle, msg.requestId, 1);
        };
        worker.postMessage({
          __nodepod_wasi_init__: true,
          source: msg.source,
          workerData: msg.workerData,
        });
        handle.postMessage({ type: "spawn-result", requestId: msg.requestId, pid: 0 });
      } catch (error) {
        handle.postMessage({
          type: "spawn-result",
          requestId: msg.requestId,
          pid: -1,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    handle.on("wasiworker-terminate", (msg: WorkerToMain_WasiWorkerTerminate) => {
      this._finishWasiWorker(handle, msg.requestId, 1);
    });

    handle.on("esbuild-module-request", () => {
      void getSharedEsbuildModule().then((module) => {
        if (handle.state === "exited") return;
        try {
          handle.postMessage({ type: "esbuild-module", module });
        } catch {
          handle.postMessage({ type: "esbuild-module", module: null });
        }
      });
    });

    handle.on("pack-save", (msg: WorkerToMain_PackSave) => {
      this._packSaver?.(msg.key);
    });

    handle.on("sqlite-preload", (msg: WorkerToMain_SqlitePreload) => {
      // no buffer: cache the bytes for later processes, nobody is waiting
      if (!msg.sab) {
        if (!this._volume.existsSync(WASM_CACHE_PATH)) void this._cacheSqliteWasm().catch(() => {});
        return;
      }
      handle.holdSync();
      void this._handleSqlitePreload(handle, msg.sab).finally(() => {
        handle.releaseSync();
      });
    });

    handle.on("sync-more", (syncSlot: number) => {
      const pending = this._syncWriters.get(syncSlot);
      if (pending && !pending.writer.writeNext()) this._syncWriters.delete(syncSlot);
    });
    handle.on("exit", () => {
      for (const [syncSlot, pending] of this._syncWriters) {
        if (pending.pid === handle.pid) this._syncWriters.delete(syncSlot);
      }
    });

    handle.on("spawn-sync", (msg: WorkerToMain_SpawnSync) => {
      if (!this._syncBuffer) {
        return;
      }

      const quoteShell = (a: string) =>
        a === ""
          ? "''"
          : /^[a-zA-Z0-9_./:@%+=,-]+$/.test(a)
            ? a
            : `'${a.replace(/'/g, `'\\''`)}'`;
      const fullCmd = msg.shellCommand ??
        (msg.args.length
          ? `${quoteShell(msg.command)} ${msg.args.map(quoteShell).join(" ")}`
          : quoteShell(msg.command));
      const signalError = (exitCode: number) => {
        try {
          new SyncResultWriter(this._syncBuffer!, msg.syncSlot, exitCode, "", "", SYNC_STATUS_ERROR).writeNext();
        } catch {
          // buffer unusable, worker will time out
        }
      };

      try {
        const childHandle = this.spawn({
          command: msg.command,
          args: msg.args,
          cwd: msg.cwd,
          env: childEnv(msg.env),
          parentPid: handle.pid,
        });

        // must track for Ctrl+C signal propagation via _killDescendants
        if (!this._childPids.has(handle.pid)) {
          this._childPids.set(handle.pid, new Set());
        }
        this._childPids.get(handle.pid)!.add(childHandle.pid);

        // spawnSync defaults to 'inherit' when stdio is omitted (matches node,
        // since it's usually used for interactive children like npm install
        // under create-vite).
        const stdinInherits = !msg.stdio || msg.stdio[0] === "inherit";
        if (stdinInherits) this._inheritStdinChildren.add(childHandle.pid);
        if (!msg.stdio || msg.stdio[1] === "inherit") this._shareTerminal(handle, childHandle);

        handle.holdExit();
        handle.holdShellDone();
        handle.holdSync(); // parent is blocked on Atomics.wait — stdin has to bypass

        const sendExec = () => {
          childHandle.exec({
            type: "exec",
            filePath: "",
            args: msg.args,
            cwd: msg.cwd,
            env: childEnv(msg.env),
            isShell: true,
            shellCommand: fullCmd,
            // captured output (execSync's default) is a pipe, not a terminal
            stdoutIsTTY: (!msg.stdio || msg.stdio[1] === "inherit") && handle.stdoutIsTTY,
          });
        };

        if (childHandle.state === "running") {
          sendExec();
        } else {
          childHandle.on("ready", sendExec);
        }

        // parent is blocked on Atomics.wait, can't process postMessage — emit
        // directly. only streams the child shares with the parent show up in
        // its output; piped ones are captured for the result (node: execSync
        // captures stdout and passes stderr through, spawnSync captures both)
        if (!msg.stdio || msg.stdio[1] === "inherit") {
          childHandle.on("stdout", (data: string) => {
            handle.emit("stdout", data);
          });
        }
        if (!msg.stdio || msg.stdio[2] === "inherit") {
          childHandle.on("stderr", (data: string) => {
            handle.emit("stderr", data);
          });
        }

        childHandle.on("stdin-raw-status", (isRaw: boolean) => {
          handle.emit("stdin-raw-status", isRaw);
        });

        childHandle.on("exit", (exitCode: number) => {
          try {
            // stdout and stderr, in as many chunks as they need: the worker
            // asks for each further one with "sync-more"
            const writer = new SyncResultWriter(
              this._syncBuffer!,
              msg.syncSlot,
              exitCode,
              childHandle.stdout,
              childHandle.stderr,
            );
            if (writer.writeNext()) this._syncWriters.set(msg.syncSlot, { pid: handle.pid, writer });
          } catch {
            signalError(1);
          }

          const children = this._childPids.get(handle.pid);
          if (children) {
            children.delete(childHandle.pid);
            if (children.size === 0) this._childPids.delete(handle.pid);
          }
          this._inheritStdinChildren.delete(childHandle.pid);
          this._ttyChildren.delete(childHandle.pid);

          handle.releaseSync();
          handle.releaseExit();
          handle.releaseShellDone();
        });

        childHandle.on("worker-error", () => {
          signalError(1);
          const children = this._childPids.get(handle.pid);
          if (children) {
            children.delete(childHandle.pid);
            if (children.size === 0) this._childPids.delete(handle.pid);
          }
          this._inheritStdinChildren.delete(childHandle.pid);
          this._ttyChildren.delete(childHandle.pid);
          handle.releaseSync();
          handle.releaseExit();
          handle.releaseShellDone();
        });
      } catch {
        signalError(1);
      }
    });

    handle.on("server-listen", (port: number, hostname: string) => {
      this.registerServerPort(port, handle.pid);
      this.emit("server-listen", handle.pid, port, hostname);
    });

    handle.on("server-close", (port: number) => {
      // a killed process's ports are already closed, and the port may have a new owner since
      if (this._serverPorts.get(port) !== handle.pid) return;
      this.unregisterServerPort(port);
      this.emit("server-close", handle.pid, port);
    });

    handle.on("http-response", (msg: WorkerToMain_HttpResponse) => {
      const entry = this._httpCallbacks.get(msg.requestId);
      if (entry) entry.fn(msg);
    });

    handle.on("http-client-request", (msg: WorkerToMain_HttpClientRequest) => {
      this._handleWorkerHttpClientRequest(handle, msg);
    });

    handle.on("ws-frame", (msg: any) => {
      this.emit("ws-frame", msg);
    });

    handle.on("cwd-change", (cwd: string) => {
      this.emit("cwd-change", handle.pid, cwd);
    });

    handle.on("stdin-raw-status", (isRaw: boolean) => {
      this.emit("stdin-raw-status", handle.pid, isRaw);
    });

    handle.on("worker-error", (message: string, stack?: string) => {
      this.emit("error", handle.pid, message, stack);
    });
  }

  private static readonly SAB_STATUS_PENDING = 0;
  private static readonly SAB_STATUS_OK = 1;
  private static readonly SAB_STATUS_FAIL = 2;

  // wa-sqlite's wasm in the volume's cache path (fetched on first use)
  private _sqliteWasmFetch: Promise<Uint8Array> | null = null;
  private async _cacheSqliteWasm(): Promise<Uint8Array> {
    if (this._volume.existsSync(WASM_CACHE_PATH)) {
      return new Uint8Array(this._volume.readFileSync(WASM_CACHE_PATH));
    }
    this._sqliteWasmFetch ??= (async () => {
      const resp = await fetch(CDN_WA_SQLITE_WASM);
      if (!resp.ok) {
        throw new Error(`fetch wa-sqlite.wasm failed: ${resp.status}`);
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (this._vfsBridge) {
        this._vfsBridge.handleWorkerWrite(WASM_CACHE_PATH, bytes);
      } else {
        const parent = WASM_CACHE_PATH.substring(
          0,
          WASM_CACHE_PATH.lastIndexOf("/"),
        );
        if (parent && !this._volume.existsSync(parent)) {
          this._volume.mkdirSync(parent, { recursive: true });
        }
        this._volume.writeFileSync(WASM_CACHE_PATH, bytes);
      }
      precompileWasm(bytes);
      return bytes;
    })().finally(() => {
      this._sqliteWasmFetch = null;
    });
    return this._sqliteWasmFetch;
  }

  private async _handleSqlitePreload(
    handle: ProcessHandle,
    sab: Int32Array,
  ): Promise<void> {
    const notify = (status: number, byteLength = 0): void => {
      Atomics.store(sab, 1, byteLength);
      Atomics.store(sab, 0, status);
      Atomics.notify(sab, 0);
    };

    try {
      const payloadView = new Uint8Array(
        sab.buffer,
        WASM_SAB_HEADER_BYTES,
        WASM_SAB_MAX_BYTES,
      );

      const bytes = await this._cacheSqliteWasm();

      if (bytes.byteLength > payloadView.byteLength) {
        throw new Error(
          `wa-sqlite.wasm too large for preload SAB (${bytes.byteLength} > ${payloadView.byteLength})`,
        );
      }

      payloadView.set(bytes);
      notify(ProcessManager.SAB_STATUS_OK, bytes.byteLength);
    } catch (err) {
      if (typeof console !== "undefined") {
        console.warn("[node:sqlite] host preload failed:", err);
      }
      notify(ProcessManager.SAB_STATUS_FAIL);
    }
  }

  private _relistInWorkers(paths: string[]): void {
    if (this._processes.size === 0) return;
    const dirs = new Set<string>();
    for (const path of paths) {
      const slash = path.lastIndexOf("/");
      dirs.add(slash <= 0 ? "/" : path.slice(0, slash));
    }
    const list = [...dirs];
    for (const [, handle] of this._processes) {
      if (handle.state === "exited") continue;
      try {
        handle.postMessage({ type: "vfs-relist", paths: list });
      } catch {
        /* exiting */
      }
    }
  }

  private _createEmptySnapshot(): VFSBinarySnapshot {
    return {
      manifest: [],
      data: new ArrayBuffer(0),
    };
  }

  // content larger than this is broadcast as a path-only invalidation in lean
  // mode — workers drop their copy and re-pull over the lazy fs proxy.
  // TODO(plan 013/011): once lean spawns are the default, the invalidation
  // path can become the norm for all sizes (pure pull model, no byte traffic).
  private static readonly VFS_BROADCAST_MAX_BYTES = 4 * 1024 * 1024;

  /** Whether any process that hasn't exited would receive a broadcast. */
  hasLiveProcesses(): boolean {
    for (const handle of this._processes.values()) {
      if (handle.state !== "exited") return true;
    }
    return false;
  }

  broadcastVFSChange(path: string, content: ArrayBuffer | null, isDirectory: boolean, excludePid: number): void {
    // build the outgoing payload once — postMessage without a transfer list
    // structured-clones per recipient, so no explicit per-recipient copy is
    // needed on the main thread. copy only if the source is SAB-backed
    // (TypeScript lets SAB satisfy ArrayBuffer; SAB can't be cloned to workers)
    let payload: ArrayBuffer | null = null;
    if (content) {
      if (typeof SharedArrayBuffer !== "undefined" && (content as unknown) instanceof SharedArrayBuffer) {
        payload = new ArrayBuffer(content.byteLength);
        new Uint8Array(payload).set(new Uint8Array(content));
      } else {
        payload = content;
      }
    }

    // size gate: only when workers can re-pull the bytes (lean mode + SAB)
    const invalidateInstead =
      payload !== null &&
      !isDirectory &&
      payload.byteLength > ProcessManager.VFS_BROADCAST_MAX_BYTES &&
      this._spawnSnapshotMode === "lean" &&
      this._syncBuffer !== null;

    for (const [pid, handle] of this._processes) {
      if (pid === excludePid || handle.state === "exited") continue;
      try {
        if (invalidateInstead) {
          handle.postMessage({ type: "vfs-invalidate", path });
        } else {
          handle.postMessage({
            type: "vfs-sync",
            path,
            content: payload,
            isDirectory,
          });
        }
      } catch {
        /* ignore */
      }
    }
  }
}
