// ProcessHandle — per-process main-thread state.
// Tracks lifecycle, routes I/O, emits events for each spawned worker.

import { EventEmitter } from "../polyfills/events.js";
import type { HostWorker } from "../host/types.js";
import { endsProcess, signalExitCode } from "../helpers/signals.js";
import { attachWasmMessageMetadata, receiveWasmMessageMetadata } from "../helpers/wasm-message-metadata.js";
import { withoutContent, type VolumeChange } from "../helpers/volume-changes.js";
import type {
  MainToWorkerMessage,
  WorkerToMainMessage,
  SpawnConfig,
  MainToWorker_Init,
  MainToWorker_Exec,
  ProcessPlace,
  TerminalStreams,
  VFSCatchUp,
} from "./worker-protocol.js";

/** What a message says of files, if it is about those: without what is in them. */
function describeChanges(msg: MainToWorkerMessage): VolumeChange[] | null {
  switch (msg.type) {
    case "vfs-sync":
      return [withoutContent(msg.change)];
    case "vfs-snapshot":
      return msg.snapshot.manifest.map(({ path, isDirectory, symlinkTarget, length: size, mode, mtimeMs }) =>
        symlinkTarget !== undefined
          ? { kind: "symlink", path, target: symlinkTarget }
          : isDirectory ? { kind: "directory", path, mode } : { kind: "stale", path, size, mode, mtimeMs });
    case "vfs-relist":
      return msg.paths.map((path) => ({ kind: "listing", path }));
    default:
      return null;
  }
}

// after this many of its changes a process hears that they were made here too
const CONFIRMED_CHANGES = 1000;
const MAX_HANDLE_OUTPUT_BYTES = 5_000_000;
const PROCESS_READY_TIMEOUT_MS = 30_000;
// how long a process may take to notice a signal
const SIGNAL_TIMEOUT_MS = 250;

/* ------------------------------------------------------------------ */
/*  ProcessHandle                                                      */
/* ------------------------------------------------------------------ */

export type ProcessState = "starting" | "running" | "exited";

export class ProcessHandle extends EventEmitter {
  readonly pid: number;
  worker: HostWorker;
  readonly command: string;
  readonly args: string[];
  readonly parentPid?: number;
  /** What it is to the others. */
  readonly place: ProcessPlace;
  readonly isThread: boolean;
  readonly startedAt = Date.now();
  // the signals its program has listeners for
  private _listensTo = new Set<string>();
  private _signalTimer: ReturnType<typeof setTimeout> | null = null;

  private _state: ProcessState = "starting";
  private _exitCode: number | undefined;
  private _stdout = "";
  private _stderr = "";
  private _fallbackWorker: (() => HostWorker) | null;
  private _pendingInit: { msg: MainToWorker_Init; transfer: Transferable[] } | null = null;
  // messages posted while init waits for the probe: sent after init, in order,
  // so file syncs made meanwhile aren't dropped by a worker without a volume
  private _queuedBeforeInit: Array<{ msg: MainToWorkerMessage; transfer?: Transferable[] }> = [];
  private _probeTimer: ReturnType<typeof setTimeout> | null = null;
  private _readyTimer: ReturnType<typeof setTimeout> | null = null;

  // When > 0, "exit" is deferred — children still running, output keeps flowing
  private _exitHoldCount = 0;
  private _deferredExit: { exitCode: number; stdout: string; stderr: string } | null = null;

  // Same deferral for "shell-done" in persistent mode
  private _shellDoneHoldCount = 0;
  private _deferredShellDone: { exitCode: number; stdout: string; stderr: string } | null = null;

  // When > 0, worker is blocked on Atomics.wait() — stdin can't be delivered via postMessage
  private _syncBlockedCount = 0;

  get workerExited(): boolean { return this._deferredExit !== null || this._state === "exited"; }
  get shellCommandDone(): boolean { return this._deferredShellDone !== null; }
  get syncBlocked(): boolean { return this._syncBlockedCount > 0; }
  holdSync(): void { this._syncBlockedCount++; }
  releaseSync(): void { this._syncBlockedCount = Math.max(0, this._syncBlockedCount - 1); }

  // what changes in the files while the worker waits for a child
  private _heldChanges: VolumeChange[] | null = null;
  private _sentChanges = 0;
  holdChanges(): void { this._heldChanges ??= []; }
  takeChanges(): VFSCatchUp {
    const changes = this._heldChanges ?? [];
    this._heldChanges = null;
    return { changes, sent: this._sentChanges };
  }

  // how many of its own changes are made here, and how many of those it knows of
  private _madeChanges = 0;
  private _confirmedChanges = 0;

  /** What it did with a file is done here too. */
  confirmChange(): void {
    this._madeChanges++;
    if (this._madeChanges - this._confirmedChanges < CONFIRMED_CHANGES) return;
    this._confirmedChanges = this._madeChanges;
    this.postMessage({ type: "vfs-seen", seen: this._madeChanges });
  }

  /** Tells it what another process did with a file. */
  sendChange(change: VolumeChange): void {
    this._confirmedChanges = this._madeChanges;
    this.postMessage({ type: "vfs-sync", change, seen: this._madeChanges });
  }

  get stdout(): string { return this._stdout; }
  get stderr(): string { return this._stderr; }

  private _trim(s: string): string {
    return s.length > MAX_HANDLE_OUTPUT_BYTES
      ? s.slice(-Math.floor(MAX_HANDLE_OUTPUT_BYTES * 0.75))
      : s;
  }

  get state(): ProcessState { return this._state; }
  get exitCode(): number | undefined { return this._exitCode; }

  constructor(worker: HostWorker, config: SpawnConfig, fallbackWorker?: () => HostWorker) {
    super();
    this.pid = config.snapshot ? Math.floor(Math.random() * 90000) + 10000 : 0; // will be set properly
    this.worker = worker;
    this.command = config.command;
    this.args = config.args;
    this.parentPid = config.parentPid;
    this.place = config.place;
    this.isThread = !!config.isThread;
    this._fallbackWorker = fallbackWorker ?? null;

    this._setupWorkerListeners(worker);
  }

  _setPid(pid: number): void {
    (this as any).pid = pid;
  }

  postMessage(msg: MainToWorkerMessage, transfer?: Transferable[]): void {
    if (this._heldChanges) {
      const changes = describeChanges(msg);
      if (changes) {
        for (const change of changes) this._heldChanges.push(change);
        return;
      }
    }
    if (msg.type === "vfs-sync") this._sentChanges++;
    if (this._pendingInit) {
      this._queuedBeforeInit.push({ msg, transfer });
      return;
    }
    this.worker.postMessage(attachWasmMessageMetadata(msg), transfer ?? []);
  }

  private _sendPendingInit(): void {
    const pending = this._pendingInit;
    if (!pending) return;
    this._pendingInit = null;
    this.postMessage(pending.msg, pending.transfer);
    const queued = this._queuedBeforeInit;
    this._queuedBeforeInit = [];
    for (const { msg, transfer } of queued) this.postMessage(msg, transfer);
  }

  init(initMsg: MainToWorker_Init, extraTransfer?: Transferable[]): void {
    const transfer: Transferable[] = [];
    if (initMsg.snapshot.data.byteLength > 0) {
      transfer.push(initMsg.snapshot.data);
    }
    if (extraTransfer) transfer.push(...extraTransfer);
    this._readyTimer = setTimeout(() => {
      this.emit("worker-error", `Process did not become ready within ${PROCESS_READY_TIMEOUT_MS}ms`, undefined);
      this._terminate(1);
    }, PROCESS_READY_TIMEOUT_MS);
    if (this._fallbackWorker) {
      this._pendingInit = { msg: initMsg, transfer };
      this.worker.postMessage({ type: "probe" });
      this._probeTimer = setTimeout(() => this._activateFallback(), 2_000);
      return;
    }
    this.postMessage(initMsg, transfer);
  }

  // which streams are a terminal (a child spawned with stdio "inherit" gets
  // the same)
  isTTY: TerminalStreams = { stdin: true, stdout: true, stderr: true };

  exec(execMsg: MainToWorker_Exec): void {
    if (execMsg.isTTY) this.isTTY = execMsg.isTTY;
    this.postMessage(execMsg);
  }

  sendStdin(data: string): void {
    // Forward to children via ProcessManager, which counts the children reached
    const reached = { children: 0 };
    this.emit("stdin-forward", data, reached);

    // Skip postMessage if blocked on Atomics.wait() or already exited
    if (!this.workerExited && !this.syncBlocked) {
      this.postMessage({ type: "stdin", data, forwarded: reached.children > 0 });
    }
  }

  endStdin(): void {
    // Children that inherit this stdin see it end too
    const reached = { children: 0 };
    this.emit("stdin-end-forward", reached);

    if (!this.workerExited && !this.syncBlocked) {
      this.postMessage({ type: "stdin", data: "", end: true, forwarded: reached.children > 0 });
    }
  }

  /**
   * A signal from another program, as opposed to kill(): the process ends by
   * it unless it listens to it. Returns whether there is a process.
   */
  signal(signal: string): boolean {
    if (this._state === "exited") return false;
    const listens = signal !== "SIGKILL" && this._listensTo.has(signal);
    const ends = endsProcess(signal) && !listens;
    if (ends && this._deferredExit) {
      // (it has ended already: only its children are left)
      this._terminate(this._deferredExit.exitCode);
    } else if (ends && (signal === "SIGKILL" || this._state === "starting")) {
      this._terminate(signalExitCode(signal), signal);
    } else if (ends || listens) {
      this.postMessage({ type: "signal", signal, fromProgram: true });
      // (a busy one doesn't notice)
      if (ends) this._signalTimer ??= setTimeout(() => this._terminate(signalExitCode(signal), signal), SIGNAL_TIMEOUT_MS);
    }
    return true;
  }

  private _stopSignalTimer(): void {
    if (this._signalTimer) clearTimeout(this._signalTimer);
    this._signalTimer = null;
  }

  kill(signal: string = "SIGTERM"): void {
    this.postMessage({ type: "signal", signal });
    this.emit("signal", signal);
    if (signal === "SIGKILL") {
      this._terminate(137);
    }
  }

  // last terminal size sent to this process; children that share its tty
  // start from it (ProcessManager relays later resizes to them)
  private _terminalSize: { cols: number; rows: number } | null = null;

  get terminalSize(): { cols: number; rows: number } | null {
    return this._terminalSize;
  }

  resize(cols: number, rows: number): void {
    this._terminalSize = { cols, rows };
    this.postMessage({ type: "resize", cols, rows });
    this.emit("resize", cols, rows);
  }

  holdExit(): void {
    this._exitHoldCount++;
  }

  releaseExit(): void {
    this._exitHoldCount = Math.max(0, this._exitHoldCount - 1);
    if (this._exitHoldCount === 0 && this._deferredExit) {
      const { exitCode, stdout, stderr } = this._deferredExit;
      this._deferredExit = null;
      this._state = "exited";
      this._exitCode = exitCode;
      this.emit("exit", exitCode, stdout, stderr);
      // kill the worker so late callbacks can't post back after exit
      try { this.worker.terminate(); } catch { /* ignore */ }
    }
  }

  holdShellDone(): void {
    this._shellDoneHoldCount++;
  }

  releaseShellDone(): void {
    this._shellDoneHoldCount = Math.max(0, this._shellDoneHoldCount - 1);
    if (this._shellDoneHoldCount === 0 && this._deferredShellDone) {
      const { exitCode, stdout, stderr } = this._deferredShellDone;
      this._deferredShellDone = null;
      this.emit("shell-done", exitCode, stdout, stderr);
    }
  }

  private _terminate(exitCode: number = 1, signal?: string): void {
    if (this._state === "exited") return;
    this._state = "exited";
    this._exitCode = exitCode;
    this._deferredExit = null;
    this._pendingInit = null;
    this._queuedBeforeInit = [];
    this._exitHoldCount = 0;
    if (this._probeTimer) clearTimeout(this._probeTimer);
    if (this._readyTimer) clearTimeout(this._readyTimer);
    this._probeTimer = null;
    this._readyTimer = null;
    this._stopSignalTimer();
    try { this.worker.terminate(); } catch {
      /* ignore */
    }
    this.emit("exit", exitCode, this._stdout, this._stderr, signal);
  }

  private _setupWorkerListeners(worker: HostWorker): void {
    worker.addEventListener("message", (ev) => {
      if (worker !== this.worker) return;
      const msg = receiveWasmMessageMetadata(ev.data) as WorkerToMainMessage;
      if (!msg || !msg.type) return;

      switch (msg.type) {
        case "probe-ready":
          if (this._probeTimer) clearTimeout(this._probeTimer);
          this._probeTimer = null;
          this._fallbackWorker = null;
          this._sendPendingInit();
          break;

        case "ready":
          if (this._readyTimer) clearTimeout(this._readyTimer);
          this._readyTimer = null;
          this._state = "running";
          this.emit("ready");
          break;

        case "stdout":
          this._stdout = this._trim(this._stdout + msg.data);
          this.emit("stdout", msg.data);
          break;

        case "stderr":
          this._stderr = this._trim(this._stderr + msg.data);
          this.emit("stderr", msg.data);
          break;

        case "exit": {
          if (this._readyTimer) clearTimeout(this._readyTimer);
          this._readyTimer = null;
          const stdout = msg.stdout || this._stdout;
          const stderr = msg.stderr || this._stderr;
          this._stdout = this._trim(stdout);
          this._stderr = this._trim(stderr);
          this._stopSignalTimer();
          if (msg.signal) {
            this._terminate(msg.exitCode, msg.signal);
          } else if (this._exitHoldCount > 0) {
            // Children still running — defer exit, keep output flowing
            this._deferredExit = { exitCode: msg.exitCode, stdout, stderr };
            this.emit("worker-done", msg.exitCode);
          } else {
            this._state = "exited";
            this._exitCode = msg.exitCode;
            this.emit("exit", msg.exitCode, stdout, stderr);
            // kill the worker so late callbacks can't post back after exit
            try { this.worker.terminate(); } catch { /* ignore */ }
          }
          break;
        }

        case "console":
          this.emit("console", msg.method, msg.args);
          break;

        case "vfs-change":
          this.emit("vfs-change", msg.changes);
          break;

        case "vfs-pull":
          this.emit("vfs-pull", msg.request);
          break;

        case "vfs-missed":
          this.emit("vfs-missed", msg.path);
          break;

        case "vfs-snapshot":
          this.emit("vfs-snapshot", msg.snapshot);
          break;

        case "spawn-request":
          this.emit("spawn-request", msg);
          break;

        case "child-signal":
          this.emit("child-signal", msg);
          break;

        case "child-stdin":
          this.emit("child-stdin", msg);
          break;

        case "process-kill":
        case "process-list":
        case "vfs-catch-up":
        case "shell-announce":
          this.emit(msg.type, msg);
          break;

        case "signal-listeners":
          this._listensTo = new Set(msg.signals);
          break;

        case "signal-received":
          this._stopSignalTimer();
          break;

        case "workerthread-request":
          this.emit("workerthread-request", msg);
          break;

        case "wasiworker-request":
          this.emit("wasiworker-request", msg);
          break;

        case "wasiworker-terminate":
          this.emit("wasiworker-terminate", msg);
          break;

        case "ipc-message":
          this.emit("ipc-message", msg);
          break;

        case "ipc-disconnect":
          this.emit("ipc-disconnect", msg);
          break;

        case "spawn-sync":
          this.emit("spawn-sync", msg);
          break;

        case "sync-more":
          this.emit("sync-more", msg.syncSlot);
          break;

        case "sqlite-preload":
          this.emit("sqlite-preload", msg);
          break;

        case "pack-save":
          this.emit("pack-save", msg);
          break;

        case "esbuild-module-request":
          this.emit("esbuild-module-request");
          break;

        case "server-listen":
          this.emit("server-listen", msg.port, msg.hostname);
          break;

        case "server-close":
          this.emit("server-close", msg.port);
          break;

        case "http-request":
          this.emit("http-request", msg);
          break;

        case "http-client-request":
          this.emit("http-client-request", msg);
          break;

        case "http-response":
          this.emit("http-response", msg);
          break;

        case "shell-done": {
          const sd = msg as any;
          if (this._shellDoneHoldCount > 0) {
            this._deferredShellDone = { exitCode: sd.exitCode, stdout: sd.stdout, stderr: sd.stderr };
          } else {
            this.emit("shell-done", sd.exitCode, sd.stdout, sd.stderr);
          }
          break;
        }

        case "cwd-change":
          this.emit("cwd-change", msg.cwd);
          break;

        case "stdin-raw-status":
          this.emit("stdin-raw-status", msg.isRaw);
          break;

        case "ws-frame":
          this.emit("ws-frame", msg);
          break;

        case "error":
          this.emit("worker-error", msg.message, msg.stack);
          break;

        default:
          break;
      }
    });

    worker.addEventListener("error", (ev) => {
      if (worker !== this.worker) return;
      if (this._fallbackWorker && this._state === "starting") {
        this._activateFallback();
        return;
      }
      this.emit("worker-error", ev.message ?? "Worker error", undefined);
      if (this._state !== "exited") {
        this._terminate(1);
      }
    });
  }

  private _activateFallback(): void {
    const factory = this._fallbackWorker;
    if (!factory || this._state !== "starting") return;
    this._fallbackWorker = null;
    if (this._probeTimer) clearTimeout(this._probeTimer);
    this._probeTimer = null;
    try { this.worker.terminate(); } catch { /* ignore */ }
    try {
      this.worker = factory();
      this._setupWorkerListeners(this.worker);
      this._sendPendingInit();
    } catch (error) {
      this.emit("worker-error", error instanceof Error ? error.message : String(error), undefined);
      this._terminate(1);
    }
  }
}
