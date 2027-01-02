// Worker Protocol — typed messages for main<->worker communication.
// Flows via postMessage. Binary data (VFS snapshots) transferred zero-copy.

import type { ShellOptions } from "../shell/shell-options.js";
import type { FetchPolicy } from "../cross-origin.js";
import type { IpcSerialization } from "../helpers/ipc-channel.js";

/** Where a stream of a child goes: to the process that started it, or to where that one's own goes. */
export type StreamMode = "pipe" | "inherit" | "ignore";

/** Which streams of a process are a terminal. */
export interface TerminalStreams {
  stdin: boolean;
  stdout: boolean;
  stderr: boolean;
}

/** What a process is to the others. */
export interface ProcessPlace {
  /** The number its program sees: a thread has that of its process. */
  pid: number;
  parentPid?: number;
  /** Where the numbers start that it gives to its children. */
  firstChildPid: number;
  /** Whoever started it gave it all of its environment, so nothing is added. */
  hasWholeEnv: boolean;
  /** Its stdin isn't a terminal: everything that comes is for whoever reads it. */
  stdinIsPipe: boolean;
}

// --- VFS snapshot (binary transfer) ---

export interface VFSBinarySnapshot {
  manifest: VFSSnapshotEntry[];
  data: ArrayBuffer;
  // directory names excluded from the snapshot (lean spawn mode). the worker
  // installs a lazy fs fallback for paths under these names.
  lazyDirNames?: string[];
  // set when the snapshot is a package pack restored from the snapshot
  // cache under this key; lets the main thread page it from the cache
  // instead of keeping the forwarded bytes
  sourceKey?: string;
}

export interface VFSSnapshotEntry {
  path: string;
  offset: number;
  length: number;
  isDirectory: boolean;
  symlinkTarget?: string;
  inode?: number;
  mode?: number;
  atimeMs?: number;
  mtimeMs?: number;
  ctimeMs?: number;
  nlink?: number;
}

// --- Main -> Worker messages ---

export interface MainToWorker_Init {
  type: "init";
  pid: number;
  place: ProcessPlace;
  cwd: string;
  env: Record<string, string>;
  shell?: ShellOptions;
  snapshot: VFSBinarySnapshot;
  syncBuffer?: SharedArrayBuffer;
  // tab-side fs proxy ports, one per WASI worker the spawned process will
  // create. chrome BC workaround (see process-manager spawn). #54 follow-up
  wasiFsPorts?: MessagePort[];
  // dedicated fs proxy port for the process worker's own lazy VFS reads
  // (lean spawn mode — snapshot excluded node_modules etc.)
  lazyFsPort?: MessagePort;
  // node:sqlite engine policy for this process. "lazy" (default): nothing at
  // init — the first DatabaseSync pulls the wasm bytes from the host and
  // instantiates synchronously. "bytes": pre-cache the bytes in the pod VFS
  // during init. "engine": full engine boot before ready (forced anyway when
  // the worker has no SharedArrayBuffer, since the sync path needs it).
  sqliteStartup?: "lazy" | "bytes" | "engine";
  // shared transform store packs that exist (see transform-store.ts)
  /** persisted transform packs; null when unknown (ask for every package) */
  transformScopes?: string[] | null;
  /** the main thread saves this process's installs' package packs (pack-save) */
  deferPackSave?: boolean;
  /** the host's CORS proxy + fetch allowlist (cross-origin.ts) */
  fetchPolicy?: FetchPolicy;
}

export interface MainToWorker_Probe {
  type: "probe";
}

export interface MainToWorker_Exec {
  type: "exec";
  filePath: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  isShell?: boolean;
  shellCommand?: string;
  // there is a channel to the process that started it
  ipc?: IpcSerialization;
  execArgv?: string[];
  argv0?: string;
  // If true, worker sends "shell-done" instead of "exit" and stays alive
  persistent?: boolean;
  isWorkerThread?: boolean;
  workerData?: unknown;
  threadId?: number;
  environmentData?: Map<unknown, unknown>;
  // all of them, unless it says otherwise
  isTTY?: TerminalStreams;
}

export interface MainToWorker_Stdin {
  type: "stdin";
  data: string;
  end?: boolean;
  // true when the main thread already gave this input to a child that
  // inherits this process's stdin
  forwarded?: boolean;
}

export interface MainToWorker_Signal {
  type: "signal";
  signal: string;
  // from another program: this one may listen to it and go on. Without that,
  // whoever runs all processes wants it to end.
  fromProgram?: boolean;
  // for a shell inside this process, rather than for the process itself
  shellPid?: number;
}

export interface MainToWorker_Resize {
  type: "resize";
  cols: number;
  rows: number;
}

export interface MainToWorker_VFSSync {
  type: "vfs-sync";
  path: string;
  content: ArrayBuffer | null; // null = deleted
  isDirectory: boolean;
}

export interface MainToWorker_VFSSnapshot {
  type: "vfs-snapshot";
  snapshot: VFSBinarySnapshot;
}

// large-file change notification (lean spawn mode): no bytes on the wire,
// the worker drops its local copy and re-pulls over the lazy fs proxy on
// next access
export interface MainToWorker_VFSInvalidate {
  type: "vfs-invalidate";
  path: string;
}

// the main thread mounted entries in these directories without per-file
// broadcasts (package cache restores): listed copies are stale
export interface MainToWorker_VFSRelist {
  type: "vfs-relist";
  paths: string[];
}

export interface MainToWorker_VFSChunk {
  type: "vfs-chunk";
  chunkIndex: number;
  totalChunks: number;
  data: ArrayBuffer;
  manifest: VFSSnapshotEntry[];
}

export interface MainToWorker_SpawnResult {
  type: "spawn-result";
  requestId: number;
  pid: number;
  error?: string;
  // the system's name for it (EAGAIN), if it has one
  code?: string;
}

export interface MainToWorker_ChildOutput {
  type: "child-output";
  requestId: number;
  stream: "stdout" | "stderr";
  data: string;
}

export interface MainToWorker_ChildExit {
  type: "child-exit";
  requestId: number;
  exitCode: number;
  // what ended it, if it didn't end itself
  signal?: string;
}

export interface MainToWorker_HttpRequest {
  type: "http-request";
  requestId: number;
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | ArrayBuffer | null;
}

export interface MainToWorker_HttpClientResponse {
  type: "http-client-response";
  requestId: number;
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[]>;
  body: string | ArrayBuffer;
  // no virtual server listens on the requested port: the client should see
  // ECONNREFUSED (node parity) rather than a synthetic HTTP status
  connectionRefused?: boolean;
}

export interface MainToWorker_IPC {
  type: "ipc-message";
  data: unknown;
  // browser MessagePorts transferred with a worker_threads message; `data`
  // refers to them by index (see encodeTransfer in polyfills/worker_threads)
  ports?: MessagePort[];
  // Routes to a specific fork callback when sent to a parent worker
  targetRequestId?: number;
}

export interface IPCDisconnect {
  type: "ipc-disconnect";
  targetRequestId?: number;
}

export interface MainToWorker_WsUpgrade {
  type: "ws-upgrade";
  uid: string;
  port: number;
  path: string;
  headers: Record<string, string>;
}

export interface MainToWorker_WsData {
  type: "ws-data";
  uid: string;
  frame: number[]; // encoded WS frame bytes (number[] for postMessage)
}

export interface MainToWorker_WsClose {
  type: "ws-close";
  uid: string;
  code: number;
}

// Session-wide compiled esbuild-wasm module (null when unavailable), sent in
// reply to WorkerToMain_EsbuildModuleRequest.
export interface MainToWorker_EsbuildModule {
  type: "esbuild-module";
  module: WebAssembly.Module | null;
}

export type MainToWorkerMessage =
  | MainToWorker_EsbuildModule
  | MainToWorker_Init
  | MainToWorker_Probe
  | MainToWorker_Exec
  | MainToWorker_Stdin
  | MainToWorker_Signal
  | MainToWorker_Resize
  | MainToWorker_VFSSync
  | MainToWorker_VFSSnapshot
  | MainToWorker_VFSInvalidate
  | MainToWorker_VFSRelist
  | MainToWorker_VFSChunk
  | MainToWorker_SpawnResult
  | MainToWorker_ChildOutput
  | MainToWorker_ChildExit
  | MainToWorker_HttpRequest
  | MainToWorker_HttpClientResponse
  | MainToWorker_IPC
  | IPCDisconnect
  | MainToWorker_WsUpgrade
  | MainToWorker_WsData
  | MainToWorker_WsClose;

// --- Worker -> Main messages ---

export interface WorkerToMain_Ready {
  type: "ready";
  pid: number;
}

export interface WorkerToMain_ProbeReady {
  type: "probe-ready";
}

export interface WorkerToMain_Stdout {
  type: "stdout";
  data: string;
}

export interface WorkerToMain_Stderr {
  type: "stderr";
  data: string;
}

export interface WorkerToMain_Exit {
  type: "exit";
  exitCode: number;
  // what ended it, if it didn't end itself
  signal?: string;
  stdout: string;
  stderr: string;
}

export interface WorkerToMain_Console {
  type: "console";
  method: string;
  args: string[];
}

export interface WorkerToMain_VFSWrite {
  type: "vfs-write";
  path: string;
  content: ArrayBuffer;
  isDirectory: boolean;
}

export interface WorkerToMain_VFSDelete {
  type: "vfs-delete";
  path: string;
}

// the vfs-write / vfs-delete messages of one burst of changes (a directory
// moved or removed: an install's package landing in node_modules), in order
export interface WorkerToMain_VFSBatch {
  type: "vfs-batch";
  ops: Array<
    | { path: string; content: ArrayBuffer; isDirectory: boolean }
    | { path: string; deleted: true }
  >;
}

export interface WorkerToMain_VFSSnapshot {
  type: "vfs-snapshot";
  snapshot: VFSBinarySnapshot;
}

// chmod/chown/utimes in a worker: watchers don't see metadata changes, so
// they travel separately from vfs-write. only the fields the call changed
// are set (a lazily fetched worker copy has made-up values for the rest)
export interface WorkerToMain_VFSMeta {
  type: "vfs-meta";
  path: string;
  mode?: number;
  uid?: number;
  gid?: number;
  atimeMs?: number;
  mtimeMs?: number;
}

/** A process to start. */
export interface ChildRequest {
  // whoever starts it hands out its number
  pid?: number;
  // the process it is a child of, if that is a shell inside the one that asks
  parentPid?: number;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  // for each stream, or one for all
  stdio?: StreamMode | StreamMode[];
  // input that is there already
  stdin?: string[];
  stdinEnded?: boolean;
  // node's own options, already parsed, for a child that runs a file
  execArgv?: string[];
  argv0?: string;
}

export interface WorkerToMain_SpawnRequest extends ChildRequest {
  type: "spawn-request";
  // what goes to the child later, and comes from it, names this request
  requestId: number;
  shell?: ShellOptions;
  // started by a background job (`cmd &`): the parent's shell line doesn't wait for it
  background?: boolean;
  // the process that starts it can end before it
  detached?: boolean;
  // a channel for messages between the two
  ipc?: IpcSerialization;
  // files that get its output, by stream
  files?: Record<number, string>;
}

export interface WorkerToMain_ChildSignal {
  type: "child-signal";
  requestId: number;
  signal: string;
}

/** A signal for a process that isn't a child. With a slot, the exit code there is 1 if it doesn't exist. */
export interface WorkerToMain_ProcessKill {
  type: "process-kill";
  // a negative one is for all processes of a detached one
  pid: number;
  signal: string | 0;
  syncSlot: number;
}

/** Asks for all programs that run: a ProgramInfo[] as JSON. */
export interface WorkerToMain_ProcessList {
  type: "process-list";
  syncSlot: number;
}

export interface ProgramInfo {
  pid: number;
  parentPid: number;
  command: string;
  startedAt: number;
}

/** A shell that runs inside the process: `command` is null when it no longer does. */
export interface WorkerToMain_ShellAnnounce {
  type: "shell-announce";
  pid: number;
  command: string | null;
}

/** A program's signal has arrived: the process does with it what it has to. */
export interface WorkerToMain_SignalReceived {
  type: "signal-received";
}

/** The signals that the program has listeners for. Others end it. */
export interface WorkerToMain_SignalListeners {
  type: "signal-listeners";
  signals: string[];
}

export interface WorkerToMain_ChildStdin {
  type: "child-stdin";
  requestId: number;
  data: string;
  end?: boolean;
}

export interface WorkerToMain_WorkerThreadRequest {
  type: "workerthread-request";
  requestId: number;
  modulePath: string; // absolute path, or inline code if isEval
  isEval?: boolean;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  workerData: unknown;
  threadId: number;
  environmentData?: Map<unknown, unknown>;
}

export interface WorkerToMain_WasiWorkerRequest {
  type: "wasiworker-request";
  requestId: number;
  source: string;
  name: string;
  workerData: unknown;
}

export interface WorkerToMain_WasiWorkerTerminate {
  type: "wasiworker-terminate";
  requestId: number;
}

export interface WorkerToMain_SpawnSync extends ChildRequest {
  type: "spawn-sync";
  syncSlot: number; // index in the sync SAB for Atomics.wait/notify
  // what it may take, in ms, and how many bytes each stream may give
  timeout?: number;
  maxBuffer?: number;
  // what it gets when it takes or gives more
  killSignal?: string;
  // the worker asks for the changed files itself once it has the result ("vfs-catch-up")
  catchesUp?: boolean;
}

// A worker that waits gets no messages, so it asks what has changed in the
// files meanwhile before it goes on: a VFSChange[] as JSON.
export interface WorkerToMain_VFSCatchUp {
  type: "vfs-catch-up";
  syncSlot: number;
}

/** `listing`: something in that folder. */
export type VFSChange = [path: string, kind: "file" | "directory" | "link" | "gone" | "listing", target?: string];

// the worker read one chunk of a sync result and wants the next
export interface WorkerToMain_SyncMore {
  type: "sync-more";
  syncSlot: number;
}

export interface WorkerToMain_ServerListen {
  type: "server-listen";
  port: number;
  hostname: string;
}

export interface WorkerToMain_ServerClose {
  type: "server-close";
  port: number;
}

export interface WorkerToMain_HttpRequest {
  type: "http-request";
  requestId: number;
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface WorkerToMain_HttpClientRequest {
  type: "http-client-request";
  requestId: number;
  port: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface WorkerToMain_CwdChange {
  type: "cwd-change";
  cwd: string;
}

export interface WorkerToMain_StdinRawStatus {
  type: "stdin-raw-status";
  isRaw: boolean;
}

export interface WorkerToMain_HttpResponse {
  type: "http-response";
  requestId: number;
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[]>;
  body: string | ArrayBuffer;
}

export interface WorkerToMain_IPC {
  type: "ipc-message";
  data: unknown;
  // browser MessagePorts transferred with a worker_threads message; `data`
  // refers to them by index (see encodeTransfer in polyfills/worker_threads)
  ports?: MessagePort[];
  targetRequestId?: number;
}

export interface WorkerToMain_ShellDone {
  type: "shell-done";
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface WorkerToMain_Error {
  type: "error";
  message: string;
  stack?: string;
}

export interface WorkerToMain_SqlitePreload {
  type: "sqlite-preload";
  /**
   * SharedArrayBuffer layout:
   *   [0] status (0 pending, 1 ok, 2 fail)
   *   [1] wasm byte length (set by main on success)
   *   bytes [16..] wasm payload (main writes, worker reads after notify)
   * null: only cache the bytes on the main thread; no answer is sent
   */
  sab: Int32Array | null;
}

export interface WorkerToMain_WsFrame {
  type: "ws-frame";
  uid: string;
  kind: string; // "open" | "text" | "binary" | "close" | "error"
  data?: string;
  bytes?: number[];
  code?: number;
  message?: string;
}

export interface WorkerToMain_EsbuildModuleRequest {
  type: "esbuild-module-request";
}

export type WorkerToMainMessage =
  | WorkerToMain_EsbuildModuleRequest
  | WorkerToMain_Ready
  | WorkerToMain_ProbeReady
  | WorkerToMain_Stdout
  | WorkerToMain_Stderr
  | WorkerToMain_Exit
  | WorkerToMain_Console
  | WorkerToMain_VFSWrite
  | WorkerToMain_VFSDelete
  | WorkerToMain_VFSBatch
  | WorkerToMain_VFSSnapshot
  | WorkerToMain_VFSMeta
  | WorkerToMain_SpawnRequest
  | WorkerToMain_ChildSignal
  | WorkerToMain_ChildStdin
  | WorkerToMain_ProcessKill
  | WorkerToMain_ProcessList
  | WorkerToMain_VFSCatchUp
  | WorkerToMain_ShellAnnounce
  | WorkerToMain_SignalReceived
  | WorkerToMain_SignalListeners
  | WorkerToMain_WorkerThreadRequest
  | WorkerToMain_WasiWorkerRequest
  | WorkerToMain_WasiWorkerTerminate
  | WorkerToMain_SpawnSync
  | WorkerToMain_SyncMore
  | WorkerToMain_ServerListen
  | WorkerToMain_ServerClose
  | WorkerToMain_HttpRequest
  | WorkerToMain_HttpClientRequest
  | WorkerToMain_CwdChange
  | WorkerToMain_StdinRawStatus
  | WorkerToMain_HttpResponse
  | WorkerToMain_IPC
  | IPCDisconnect
  | WorkerToMain_ShellDone
  | WorkerToMain_Error
  | WorkerToMain_SqlitePreload
  | WorkerToMain_PackSave
  | WorkerToMain_WsFrame;

/** An install finished: save its node_modules as the package pack `key`. */
export interface WorkerToMain_PackSave {
  type: "pack-save";
  key: string;
}

// --- Spawn config ---

export interface SpawnConfig {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  shell?: ShellOptions;
  snapshot: VFSBinarySnapshot;
  syncBuffer?: SharedArrayBuffer;
  parentPid?: number;
  place: ProcessPlace;
  isThread?: boolean;
}

// --- Process info ---

export interface ProcessInfo {
  pid: number;
  command: string;
  args: string[];
  state: "starting" | "running" | "exited";
  exitCode?: number;
  parentPid?: number;
}
