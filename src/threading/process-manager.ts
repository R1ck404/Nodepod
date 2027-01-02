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
  WorkerToMain_ChildSignal,
  WorkerToMain_ChildStdin,
  WorkerToMain_IPC,
  WorkerToMain_ProcessKill,
  WorkerToMain_ProcessList,
  WorkerToMain_VFSCatchUp,
  WorkerToMain_ShellAnnounce,
  ChildRequest,
  IPCDisconnect,
  MainToWorker_Exec,
  ProcessPlace,
  ProgramInfo,
  StreamMode,
  TerminalStreams,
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
import { SyncResultWriter, type SyncResult } from "./sync-channel.js";
import { textToBytes } from "../helpers/byte-text.js";
import { firstChildPid, PidRange } from "../helpers/process-ids.js";
import { shellCommandFromArgv } from "../shell/shell-helpers.js";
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
// how long output for a file waits for more
const FILE_OUTPUT_DELAY_MS = 20;

const stdioModes = (stdio: ChildRequest["stdio"] = "pipe"): StreamMode[] =>
  typeof stdio === "string" ? [stdio, stdio, stdio] : stdio;

const isNode = (command: string): boolean => /(?:^|\/)node$/.test(command);
const isShell = (command: string): boolean => /^(?:(?:\/usr)?\/bin\/)?(?:ba)?sh$/.test(command);

function concat(pieces: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
  let at = 0;
  for (const piece of pieces) {
    bytes.set(piece, at);
    at += piece.length;
  }
  return bytes;
}

/** How a process starts that another one asks for. */
type ChildStart = ChildRequest & Partial<Pick<WorkerToMain_SpawnRequest, "requestId" | "shell" | "background" | "detached" | "ipc">>;

interface ChildEvents {
  output(stream: "stdout" | "stderr", data: string, mode: StreamMode): void;
  exit(exitCode: number, signal: string | undefined): void;
}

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
  // (those of their children start at 1000)
  private _pids = new PidRange(100, 900);
  private _started = 0;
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
  // children that don't end with the one that started them
  private _detachedChildren = new Set<number>();
  // children by the process that asked for them and the number of its request
  private _requested = new Map<string, ProcessHandle>();
  // shells that run inside a process, by pid
  private _shells = new Map<number, { owner: ProcessHandle; command: string; startedAt: number }>();
  // what still has to be written to files
  private _fileOutput = new Map<string, Uint8Array[]>();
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
    /** The number that whoever starts it has given it. */
    pid?: number;
    /** What its program sees as its parent, if that isn't the process that asks for it. */
    programParentPid?: number;
    /** For a thread: the process it is part of. */
    threadOf?: ProcessHandle;
    /** `env` is all it gets. */
    hasWholeEnv?: boolean;
    stdinIsPipe?: boolean;
  }): ProcessHandle {
    const stopSpawn = this._performance?.start("process.ready");
    const spawnSpan = this._profiler?.begin("process.spawn", {
      category: "processes",
      metadata: { command: config.command },
    }) ?? null;
    if (this._processes.size >= MAX_PROCESSES) {
      throw Object.assign(new Error(`Process limit exceeded (max ${MAX_PROCESSES})`), { code: "EAGAIN" });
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
        throw Object.assign(new Error(`Process tree depth limit exceeded (max ${MAX_PROCESS_DEPTH})`), { code: "EAGAIN" });
      }
    }

    const isTaken = (taken: number): boolean => this._processes.has(taken);
    const pid = config.pid !== undefined && !isTaken(config.pid) ? config.pid : this._pids.take(isTaken);
    const place: ProcessPlace = {
      pid: config.threadOf?.place.pid ?? pid,
      parentPid: config.threadOf ? config.threadOf.place.parentPid : config.programParentPid,
      firstChildPid: firstChildPid(this._started++),
      hasWholeEnv: !!config.hasWholeEnv,
      stdinIsPipe: !!config.stdinIsPipe,
    };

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
      place,
      isThread: !!config.threadOf,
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
      place,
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

  private _killDescendants(pid: number, signal: string, which: "all" | "foreground" | "attached" = "all"): void {
    const children = this._childPids.get(pid);
    if (!children) return;
    for (const childPid of children) {
      if (which !== "all" && this._detachedChildren.has(childPid)) continue;
      // as in a terminal, Ctrl-C reaches the foreground job, not background ones
      if (which === "foreground" && this._backgroundChildren.has(childPid)) continue;
      const childHandle = this._processes.get(childPid);
      if (childHandle && childHandle.state !== "exited") {
        this._killWithFallback(childHandle, signal);
        // stop stale output from dying workers leaking into the terminal
        childHandle.removeAllListeners("stdout");
        childHandle.removeAllListeners("stderr");
      }
      this._killDescendants(childPid, signal, which);
    }
  }

  /** A program gives another one a signal, or with a negative number all of a detached one. False if there is none. */
  private _signal(pid: number, signal: string | 0): boolean {
    const target = Math.abs(pid);
    const handle = this._processes.get(target);
    if (handle && !handle.isThread) {
      if (pid > 0) return !handle.workerExited && (signal === 0 || handle.signal(signal));
      if (handle.state === "exited" || !(this._detachedChildren.has(target) || handle.parentPid === undefined)) return false;
      if (signal !== 0) this._signalGroup(handle, signal);
      return true;
    }
    const shell = pid > 0 && this._shells.get(target);
    if (!shell || shell.owner.workerExited) return false;
    if (signal !== 0) shell.owner.postMessage({ type: "signal", signal, shellPid: target });
    return true;
  }

  private _signalGroup(handle: ProcessHandle, signal: string): void {
    for (const pid of [...(this._childPids.get(handle.pid) ?? [])]) {
      const child = this._processes.get(pid);
      if (child && !child.isThread && !this._detachedChildren.has(pid)) this._signalGroup(child, signal);
    }
    handle.signal(signal);
  }

  /** What `ps` shows. */
  private _listPrograms(): ProgramInfo[] {
    const handles = [...this._processes.values()].filter((handle) => !handle.isThread && !handle.workerExited);
    const shells = [...this._shells].filter(([, { owner }]) => !owner.workerExited);
    const pids = new Set([...handles.map(({ pid }) => pid), ...shells.map(([pid]) => pid)]);
    // (what has lost its parent belongs to process 1)
    const parent = (pid: number | undefined): number => (pid === undefined ? 0 : pids.has(pid) ? pid : 1);
    return [
      ...handles.map(({ pid, place, command, args, startedAt }) =>
        ({ pid, parentPid: parent(place.parentPid), command: [command, ...args].join(" "), startedAt })),
      ...shells.map(([pid, { owner, command, startedAt }]) =>
        ({ pid, parentPid: parent(owner.place.pid), command: `/bin/sh -c ${command}`, startedAt })),
    ].sort((a, b) => a.pid - b.pid);
  }

  private _answer(syncSlot: number, pid: number, result: SyncResult): void {
    if (!this._syncBuffer) return;
    // in as many chunks as it needs: the worker asks for each further one with "sync-more"
    const writer = new SyncResultWriter(this._syncBuffer, syncSlot, result);
    if (writer.writeNext()) this._syncWriters.set(syncSlot, { pid, writer });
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
    this._detachedChildren.clear();
    this._requested.clear();
    this._shells.clear();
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
    this._detachedChildren.delete(pid);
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

  /**
   * Starts a process for another one, which shares its terminal and its input
   * with it as far as `request` says. What comes of it goes to `events`.
   */
  private _startChild(parent: ProcessHandle, request: ChildStart, events: ChildEvents): ProcessHandle {
    const env = childEnv(request.env);
    const [stdin, stdout, stderr] = stdioModes(request.stdio);
    const isTTY: TerminalStreams = {
      stdin: stdin === "inherit" && parent.isTTY.stdin,
      stdout: stdout === "inherit" && parent.isTTY.stdout,
      stderr: stderr === "inherit" && parent.isTTY.stderr,
    };
    const child = this.spawn({
      command: request.command,
      args: request.args,
      cwd: request.cwd,
      env,
      shell: request.shell,
      parentPid: parent.pid,
      pid: request.pid,
      programParentPid: request.parentPid ?? parent.place.pid,
      hasWholeEnv: true,
      stdinIsPipe: !isTTY.stdin,
    });
    // (nothing reaches a child that its parent stands still for)
    const key = request.requestId === undefined ? undefined : `${parent.pid}:${request.requestId}`;
    if (key) this._requested.set(key, child);
    this._addChild(parent, child);
    if (stdin === "inherit") this._inheritStdinChildren.add(child.pid);
    if (stdout === "inherit" || stderr === "inherit") this._shareTerminal(parent, child);
    if (request.background) this._backgroundChildren.add(child.pid);
    if (request.detached) this._detachedChildren.add(child.pid);
    for (const data of request.stdin ?? []) child.sendStdin(data);
    if (request.stdinEnded) child.endStdin();

    // The parent's exit, and the prompt, wait for the child (create-vite runs
    // vite dev). A background job lets the prompt return, and a detached child
    // is on its own.
    const holdsShellDone = !request.background && !request.detached;
    if (!request.detached) parent.holdExit();
    if (holdsShellDone) parent.holdShellDone();

    const disconnect = (): void => this._disconnect(child);
    if (request.ipc) {
      const targetRequestId = request.requestId;
      child.on("ipc-message", ({ data }: WorkerToMain_IPC) => {
        if (!parent.workerExited) parent.postMessage({ type: "ipc-message", targetRequestId, data });
      });
      child.on("ipc-disconnect", () => {
        if (!parent.workerExited) parent.postMessage({ type: "ipc-disconnect", targetRequestId });
      });
      // the channel closes when the parent has ended; the child's own work goes on
      parent.on("worker-done", disconnect);
    }
    child.on("stdout", (data: string) => events.output("stdout", data, stdout));
    child.on("stderr", (data: string) => events.output("stderr", data, stderr));
    child.on("stdin-raw-status", (isRaw: boolean) => parent.emit("stdin-raw-status", isRaw));
    child.on("exit", (exitCode: number, _stdout: string, _stderr: string, signal?: string) => {
      parent.removeListener("worker-done", disconnect);
      if (key) this._requested.delete(key);
      this._removeChild(parent, child);
      events.exit(exitCode, signal);
      if (!request.detached) parent.releaseExit();
      if (holdsShellDone) parent.releaseShellDone();
    });

    const start = (): void => child.exec(this._execMessage(request, env, isTTY));
    if (child.state === "running") start();
    else child.on("ready", start);
    return child;
  }

  private _execMessage(request: ChildStart, env: Record<string, string>, isTTY: TerminalStreams): MainToWorker_Exec {
    const { command, args, cwd, execArgv, argv0, ipc } = request;
    const message = { type: "exec", cwd, env, isTTY } as const;
    // With options for node itself before the file, the shell's `node` sorts
    // them out: what follows --require isn't the file to run.
    if (isNode(command) && args.length > 0 && !args[0].startsWith("-")) {
      return { ...message, filePath: args[0], args: args.slice(1), isShell: false, execArgv, argv0, ipc };
    }
    const isLine = isShell(command) && args.length === 2 && args[0] === "-c";
    const shellCommand = isLine ? args[1] : shellCommandFromArgv(command, args);
    return { ...message, filePath: "", args, isShell: true, shellCommand };
  }

  /** Tells a child that the process which started it has closed the channel between them. */
  private _disconnect(child: ProcessHandle): void {
    const tell = (): void => child.postMessage({ type: "ipc-disconnect" });
    if (child.state === "running") tell();
    // (only then it has got what it runs)
    else if (child.state === "starting") child.once("ready", tell);
  }

  private _addChild(parent: ProcessHandle, child: ProcessHandle): void {
    const children = this._childPids.get(parent.pid);
    if (children) children.add(child.pid);
    else this._childPids.set(parent.pid, new Set([child.pid]));
  }

  private _removeChild(parent: ProcessHandle, child: ProcessHandle): void {
    const children = this._childPids.get(parent.pid);
    children?.delete(child.pid);
    if (children?.size === 0) this._childPids.delete(parent.pid);
    this._inheritStdinChildren.delete(child.pid);
    this._ttyChildren.delete(child.pid);
  }

  /** Adds output to a file. Others see it a moment later. */
  private _writeOutput(path: string, text: string): void {
    const waiting = this._fileOutput.get(path);
    if (waiting) {
      waiting.push(textToBytes(text));
      return;
    }
    this._fileOutput.set(path, [textToBytes(text)]);
    setTimeout(() => this._flushOutput(path), FILE_OUTPUT_DELAY_MS);
  }

  private _flushOutput(path: string): void {
    const added = this._fileOutput.get(path);
    if (!added) return;
    this._fileOutput.delete(path);
    try {
      const before = this._volume.existsSync(path) ? [this._volume.readFileSync(path)] : [];
      const bytes = concat([...before, ...added]);
      if (this._vfsBridge) {
        this._vfsBridge.handleWorkerWrite(path, bytes);
        this._vfsBridge.broadcastChange(path, bytes.buffer as ArrayBuffer, false, -1);
      } else {
        this._volume.writeFileSync(path, bytes);
      }
    } catch {
      /* its folder is gone */
    }
  }

  private _wireHandleEvents(handle: ProcessHandle): void {
    // forward signals to all descendants, works whether parent is running or exited
    handle.on("signal", (signal: string) => {
      this._killDescendants(handle.pid, signal, signal === "SIGINT" ? "foreground" : "all");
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

    handle.on("exit", (exitCode: number, _stdout: string, _stderr: string, signal?: string) => {
      // (what it started would go on without anyone who sees it)
      if (signal) this._killDescendants(handle.pid, "SIGKILL", "attached");
      for (const [pid, { owner }] of this._shells) if (owner === handle) this._shells.delete(pid);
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
      const { requestId, files } = msg;
      try {
        const child = this._startChild(handle, msg, {
          output: (stream, data, mode) => {
            const file = files?.[stream === "stdout" ? 1 : 2];
            if (file) {
              this._writeOutput(file, data);
            } else if (mode === "inherit" && (handle.workerExited || handle.shellCommandDone)) {
              // (otherwise the parent shows it itself)
              handle.emit(stream, data);
            } else if (mode !== "ignore" && !handle.workerExited) {
              handle.postMessage({ type: "child-output", requestId, stream, data });
            }
          },
          exit: (exitCode, signal) => {
            for (const file of Object.values(files ?? {})) this._flushOutput(file);
            if (handle.workerExited) return;
            handle.postMessage({ type: "child-exit", requestId, exitCode, ...(signal ? { signal } : {}) });
          },
        });
        handle.postMessage({ type: "spawn-result", requestId, pid: child.pid });
      } catch (error) {
        handle.postMessage({
          type: "spawn-result",
          requestId,
          pid: -1,
          error: error instanceof Error ? error.message : String(error),
          code: (error as { code?: string })?.code,
        });
      }
    });

    const requested = (requestId: number | undefined): ProcessHandle | undefined => {
      const child = this._requested.get(`${handle.pid}:${requestId}`);
      return child && child.state !== "exited" ? child : undefined;
    };
    handle.on("child-signal", ({ requestId, signal }: WorkerToMain_ChildSignal) => {
      requested(requestId)?.signal(signal);
    });
    // a pipe, or input that the parent's worker got for a child that inherits
    // its stdin before that was started here (stdin-forward can't reach it)
    handle.on("child-stdin", ({ requestId, data, end }: WorkerToMain_ChildStdin) => {
      const child = requested(requestId);
      if (end) child?.endStdin();
      else child?.sendStdin(data);
    });
    handle.on("ipc-message", ({ targetRequestId, data }: WorkerToMain_IPC) => {
      requested(targetRequestId)?.postMessage({ type: "ipc-message", data });
    });
    handle.on("ipc-disconnect", ({ targetRequestId }: IPCDisconnect) => {
      const child = requested(targetRequestId);
      if (child) this._disconnect(child);
    });

    handle.on("process-kill", ({ pid, signal, syncSlot }: WorkerToMain_ProcessKill) => {
      const exists = this._signal(pid, signal);
      this._answer(syncSlot, handle.pid, { exitCode: exists ? 0 : 1, stdout: "", stderr: "" });
    });
    handle.on("process-list", ({ syncSlot }: WorkerToMain_ProcessList) => {
      this._answer(syncSlot, handle.pid, { exitCode: 0, stdout: JSON.stringify(this._listPrograms()), stderr: "" });
    });
    handle.on("vfs-catch-up", ({ syncSlot }: WorkerToMain_VFSCatchUp) => {
      this._answer(syncSlot, handle.pid, { exitCode: 0, stdout: JSON.stringify(handle.takeChanges()), stderr: "" });
    });
    handle.on("shell-announce", ({ pid, command }: WorkerToMain_ShellAnnounce) => {
      if (command === null) this._shells.delete(pid);
      else this._shells.set(pid, { owner: handle, command, startedAt: Date.now() });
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
          threadOf: handle,
          hasWholeEnv: true,
          stdinIsPipe: true,
        });
        this._addChild(handle, childHandle);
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
            });
          }
          this._removeChild(handle, childHandle);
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
      if (!this._syncBuffer) return;
      if (msg.catchesUp) handle.holdChanges();
      const output = { stdout: [] as Uint8Array[], stderr: [] as Uint8Array[] };
      const room = { stdout: msg.maxBuffer ?? Infinity, stderr: msg.maxBuffer ?? Infinity };
      let error: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = (exitCode: number, signal?: string): void => {
        clearTimeout(timer);
        this._answer(msg.syncSlot, handle.pid, {
          exitCode,
          signal,
          error,
          stdout: concat(output.stdout),
          stderr: concat(output.stderr),
        });
      };
      try {
        const child = this._startChild(handle, msg, {
          output: (stream, data, mode) => {
            // (the parent waits, so it can't show this itself)
            if (mode === "inherit") handle.emit(stream, data);
            if (mode !== "pipe" || room[stream] < 0) return;
            const bytes = textToBytes(data);
            // (what doesn't fit comes too: it has been read)
            output[stream].push(bytes);
            room[stream] -= bytes.length;
            if (room[stream] >= 0) return;
            error ??= "ENOBUFS";
            child.signal(msg.killSignal ?? "SIGTERM");
          },
          exit: (exitCode, signal) => {
            handle.releaseSync();
            answer(exitCode, signal);
          },
        });
        // (so its input has to go around the parent too)
        handle.holdSync();
        if (msg.timeout) {
          child.on("ready", () => {
            timer = setTimeout(() => {
              error ??= "ETIMEDOUT";
              child.signal(msg.killSignal ?? "SIGTERM");
            }, msg.timeout);
          });
        }
      } catch (failure) {
        error = (failure as { code?: string })?.code ?? "EAGAIN";
        answer(1);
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
