// fs polyfill -- buildFileSystemBridge(volume, getCwd) wraps MemoryVolume into a Node.js-compatible fs API

import type {
  MemoryVolume,
  FileStat,
  FileWatchHandle,
  WatchCallback,
  WatchEventKind,
  VolumeFileHandle,
} from "../memory-volume.js";
import { precompileWasm } from "../helpers/wasm-cache.js";
import { nameClasses, withName } from "../helpers/class-names.js";
import { FS_CONSTANTS } from "../constants/system.js";
import {
  invalidArgType,
  invalidArgValue,
  nodeError,
  requireBoolean,
  requireFunction,
  requireInteger,
} from "../helpers/argument-errors.js";
import {
  isDescriptor,
  isView,
  parseFileMode,
  parseFileTime,
  parseOpenFlags,
  parseOwner,
  requireBuffers,
  requireDescriptor,
  somewhere,
  toBytes,
  toContent,
  toFileOptions,
  toRead,
  toReadWith,
  toWrite,
  type FileOptions,
  type Transfer,
  type TransferOptions,
  type View,
} from "../helpers/file-arguments.js";
import { FileHandle, isIterable, stopIfAborted, type FileAccess } from "../helpers/file-handle.js";
import {
  createFileStreams,
  type FileOperations,
  type ReadStream,
  type ReadStreamOptions,
  type WriteStream,
  type WriteStreamOptions,
} from "../helpers/file-streams.js";
import { isDevice, makeParent, OpenFiles, promiseWork, retryLater } from "../helpers/open-files.js";
import { nameResults } from "../helpers/promisify-results.js";
import { BigIntStats, Stats } from "../helpers/stats.js";
import { makeSystemError } from "../helpers/system-error.js";
import {
  prefetchWasmFromCdn,
  resolveWasmAssetPath,
} from "../helpers/wasm-cdn.js";
import { Buffer } from "./buffer.js";
import { getRegistry, isExitSentinel, type Handle } from "../helpers/event-loop.js";
import { setImmediate as scheduleImmediate } from "./timers.js";
import { settledResolve } from "../helpers/sync-scope.js";

export type { FileStat, FileWatchHandle, WatchCallback, WatchEventKind };

type AnyFunction = (...args: any[]) => any;

// what a new file may have: the umask takes some of it away
const DEFAULT_MODE = 0o666;
const SYMLINK_TYPES = ["dir", "file", "junction"];
const WRITE_ANEW = FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_CREAT | FS_CONSTANTS.O_TRUNC;

// Callback-style fs completions, like node's I/O callbacks: each runs in a
// task of its own (so promise continuations and nextTicks run between two
// of them) and keeps the event loop alive until it has. One MessageChannel
// message per callback: setTimeout(0) cost >= 1ms per call and browsers
// clamp nested timers to 4ms, which made callback-driven directory walks
// crawl.
type FsCallback = { handle: Handle; fn: () => void; next: FsCallback | null };
// (a linked list: shift() takes long on an array with many thousands)
let _firstFsCallback: FsCallback | null = null;
let _lastFsCallback: FsCallback | null = null;
let _fsCallbackPort: MessagePort | null = null;

function runNextFsCallback(): void {
  const current = _firstFsCallback;
  if (!current) return;
  _firstFsCallback = current.next;
  if (!_firstFsCallback) _lastFsCallback = null;
  current.handle.close();
  try {
    current.fn();
  } catch (e) {
    if (isExitSentinel(e)) return;
    // an uncaught error in a callback, as in node
    queueMicrotask(() => {
      throw e;
    });
  }
}

function deferCallback(fn: () => void): void {
  if (typeof MessageChannel === "undefined") {
    scheduleImmediate(fn);
    return;
  }
  if (!_fsCallbackPort) {
    const channel = new MessageChannel();
    channel.port1.onmessage = runNextFsCallback;
    _fsCallbackPort = channel.port2;
  }
  const added: FsCallback = { handle: getRegistry().register("FSReqCallback"), fn, next: null };
  if (_lastFsCallback) _lastFsCallback.next = added;
  else _firstFsCallback = added;
  _lastFsCallback = added;
  _fsCallbackPort.postMessage(0);
}

/** Does the work now, and calls back later: with its results, or with an error (and `failed`). */
function answer(callback: unknown, work: () => unknown[], failed: unknown[] = [], signal?: AbortSignal): void {
  requireFunction(callback, "cb");
  const attempt = () => {
    let results: unknown[];
    try {
      stopIfAborted(signal);
      results = [null, ...work()];
    } catch (error) {
      // a mistake in the arguments is for the caller
      if (/^ERR_(?!FS_(?:CP|EISDIR))/.test((error as { code?: string } | null)?.code ?? "")) throw error;
      if (retryLater(error, attempt)) return;
      results = [error, ...failed];
    }
    deferCallback(() => {
      try {
        stopIfAborted(signal);
      } catch (error) {
        results = [error];
      }
      callback(...results);
    });
  };
  attempt();
}

/** `fs.stat(path, options, callback)` from `fs.statSync(path, options)`. */
function callbackForm(work: AnyFunction): AnyFunction {
  return (...args) => {
    const at = args.findIndex((arg) => typeof arg === "function");
    const given = at < 0 ? args : args.slice(0, at);
    const run = () => {
      const result = work(...given);
      return result === undefined ? [] : [result];
    };
    answer(at < 0 ? args.at(-1) : args[at], run, [], given.find((arg) => arg?.signal)?.signal);
  };
}

/** A promise for work that is done right away. With a signal, there's still time to stop it. */
function promised<T>(work: () => T, options?: unknown): Promise<T> {
  const signal = (options as FileOptions | null | undefined)?.signal;
  const promise = promiseWork(() => {
    stopIfAborted(signal);
    return work();
  });
  if (!signal) return promise;
  return promise.then((result) => {
    stopIfAborted(signal);
    return result;
  });
}

function rethrow(error: unknown): void {
  if (error) throw error;
}

function addFunction(target: object, name: string, value: AnyFunction): void {
  Object.defineProperty(value, "name", { value: name, configurable: true });
  (target as Record<string, unknown>)[name] = value;
}

export type PathArg = string | URL;

// what kind of entry a Dirent is, as libuv numbers them (fs.constants)
const UV_DIRENT = { UNKNOWN: 0, FILE: 1, DIR: 2, LINK: 3, FIFO: 4, SOCKET: 5, CHAR: 6, BLOCK: 7 } as const;
const kDirentType = Symbol("type");

export class Dirent {
  static { withName("Dirent", this); }

  name: string;
  parentPath: string;
  path: string;
  [kDirentType]: number;

  constructor(name: string, type: number, parentPath: string) {
    this.name = name;
    this.parentPath = parentPath;
    this.path = parentPath;
    this[kDirentType] = type;
  }

  isDirectory(): boolean {
    return this[kDirentType] === UV_DIRENT.DIR;
  }
  isFile(): boolean {
    return this[kDirentType] === UV_DIRENT.FILE;
  }
  isBlockDevice(): boolean {
    return this[kDirentType] === UV_DIRENT.BLOCK;
  }
  isCharacterDevice(): boolean {
    return this[kDirentType] === UV_DIRENT.CHAR;
  }
  isSymbolicLink(): boolean {
    return this[kDirentType] === UV_DIRENT.LINK;
  }
  isFIFO(): boolean {
    return this[kDirentType] === UV_DIRENT.FIFO;
  }
  isSocket(): boolean {
    return this[kDirentType] === UV_DIRENT.SOCKET;
  }
}

export interface Dir {
  readonly path: string;
  _entries: Dirent[];
  _pos: number;
  _closed: boolean;
  readSync(): Dirent | null;
  read(): Promise<Dirent | null>;
  read(cb: (err: Error | null, dirent: Dirent | null) => void): void;
  closeSync(): void;
  close(): Promise<void>;
  close(cb: (err: Error | null) => void): void;
  [Symbol.asyncIterator](): AsyncIterableIterator<Dirent>;
}

interface DirConstructor {
  new (dirPath: string, entries: Dirent[]): Dir;
  (this: any, dirPath: string, entries: Dirent[]): void;
  prototype: any;
}

export const Dir = function Dir(this: any, dirPath: string, entries: Dirent[]) {
  if (!this) return;
  this.path = dirPath;
  this._entries = entries;
  this._pos = 0;
  this._closed = false;
} as unknown as DirConstructor;

withName("Dir", Dir);

Dir.prototype.readSync = function readSync(this: any): Dirent | null {
  if (this._closed) throw new Error("ERR_DIR_CLOSED: Directory handle was closed");
  if (this._pos >= this._entries.length) return null;
  return this._entries[this._pos++];
};

Dir.prototype.read = function read(this: any, cb?: (err: Error | null, dirent: Dirent | null) => void): Promise<Dirent | null> | void {
  if (cb) {
    try {
      const entry = this.readSync();
      queueMicrotask(() => cb(null, entry));
    } catch (e) {
      queueMicrotask(() => cb(e as Error, null));
    }
    return;
  }
  const self = this;
  return new Promise((resolve, reject) => {
    try {
      resolve(self.readSync());
    } catch (e) {
      reject(e);
    }
  });
};

Dir.prototype.closeSync = function closeSync(this: any): void {
  this._closed = true;
};

Dir.prototype.close = function close(this: any, cb?: (err: Error | null) => void): Promise<void> | void {
  this._closed = true;
  if (cb) {
    queueMicrotask(() => cb(null));
    return;
  }
  return Promise.resolve();
};

Dir.prototype[Symbol.asyncIterator] = function(this: any): AsyncIterableIterator<Dirent> {
  const self = this;
  return {
    async next(): Promise<IteratorResult<Dirent>> {
      const entry = self.readSync();
      if (entry === null) return { done: true, value: undefined as any };
      return { done: false, value: entry };
    },
    [Symbol.asyncIterator]() { return this; },
  };
};

export class StatFs {
  type: number;
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
  files: number;
  ffree: number;
  constructor() {
    this.type = 0x61756673; // "aufs" magic number
    this.bsize = 4096;
    this.blocks = 262144;     // ~1GB virtual
    this.bfree = 131072;      // ~512MB free
    this.bavail = 131072;
    this.files = 65536;
    this.ffree = 32768;
  }
}

export class StatWatcher {
  private _listeners: Map<string, ((...args: unknown[]) => void)[]> = new Map();
  private _interval: ReturnType<typeof setInterval> | null = null;
  private _poll: (() => void) | null = null;

  start(
    _filename: string,
    _persistent?: boolean,
    interval = 5007,
    poll?: () => void,
  ): void {
    this.stop();
    this._poll = poll ?? null;
    if (!this._poll) return;
    this._interval = setInterval(() => {
      try { this._poll?.(); } catch { /* ignore */ }
    }, interval);
  }
  stop(): void {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = null;
    }
    this._poll = null;
    this._emit("stop");
  }
  ref(): this { return this; }
  unref(): this { return this; }
  on(event: string, listener: (...args: unknown[]) => void): this {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event)!.push(listener);
    return this;
  }
  once(event: string, listener: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.removeListener(event, wrapped);
      listener(...args);
    };
    return this.on(event, wrapped);
  }
  removeListener(event: string, listener: (...args: unknown[]) => void): this {
    const arr = this._listeners.get(event);
    if (arr) {
      const idx = arr.indexOf(listener);
      if (idx !== -1) arr.splice(idx, 1);
    }
    return this;
  }
  off(event: string, listener: (...args: unknown[]) => void): this {
    return this.removeListener(event, listener);
  }
  addListener(event: string, listener: (...args: unknown[]) => void): this {
    return this.on(event, listener);
  }
  removeAllListeners(event?: string): this {
    if (event) this._listeners.delete(event);
    else this._listeners.clear();
    return this;
  }
  emit(event: string, ...args: unknown[]): boolean {
    return this._emit(event, ...args);
  }
  private _emit(event: string, ...args: unknown[]): boolean {
    const arr = this._listeners.get(event);
    if (!arr || arr.length === 0) return false;
    for (const fn of arr.slice()) fn(...args);
    return true;
  }
}

type FsConstantsShape = typeof FS_CONSTANTS;

type StatOptions = { bigint?: boolean; throwIfNoEntry?: boolean };
type WriteFileOptions = FileOptions;
type Callback<T extends unknown[] = []> = (error: Error | null, ...results: T) => void;
type CpOptions = {
  recursive?: boolean;
  force?: boolean;
  errorOnExist?: boolean;
  filter?: (src: string, dest: string) => boolean;
  dereference?: boolean;
  preserveTimestamps?: boolean;
  verbatimSymlinks?: boolean;
  mode?: number;
};
type GlobOptions = {
  cwd?: string;
  exclude?: string[] | ((p: string) => boolean);
  withFileTypes?: boolean;
};
type RmOptions = { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number };

interface FsPromisesShape {
  readFile(target: PathArg): Promise<Buffer>;
  readFile(target: PathArg, enc: BufferEncoding): Promise<string>;
  readFile(
    target: PathArg,
    opts: { encoding: BufferEncoding },
  ): Promise<string>;
  readFile(
    target: PathArg,
    encOrOpts?: string | { encoding?: string | null },
  ): Promise<Buffer | string>;
  writeFile(
    target: PathArg,
    data: string | Uint8Array,
    opts?: WriteFileOptions,
  ): Promise<void>;
  appendFile(target: PathArg, data: string | Uint8Array): Promise<void>;
  stat(target: PathArg, opts?: StatOptions): Promise<FileStat | undefined>;
  lstat(target: PathArg, opts?: StatOptions): Promise<FileStat | undefined>;
  readdir(target: PathArg): Promise<string[]>;
  readdir(
    target: PathArg,
    opts?: { withFileTypes?: boolean; encoding?: string; recursive?: boolean } | string,
  ): Promise<string[] | Buffer[] | Dirent[]>;
  mkdir(
    target: PathArg,
    opts?: { recursive?: boolean; mode?: number },
  ): Promise<string | undefined>;
  unlink(target: PathArg): Promise<void>;
  rmdir(target: PathArg): Promise<void>;
  rm(target: PathArg, opts?: RmOptions): Promise<void>;
  rename(src: PathArg, dest: PathArg): Promise<void>;
  access(target: PathArg, mode?: number): Promise<void>;
  realpath(target: PathArg): Promise<string>;
  copyFile(src: PathArg, dest: PathArg): Promise<void>;
  symlink(target: PathArg, path: PathArg, type?: string): Promise<void>;
  readlink(target: PathArg): Promise<string>;
  link(existingPath: PathArg, newPath: PathArg): Promise<void>;
  chmod(target: PathArg, mode: number): Promise<void>;
  chown(target: PathArg, uid: number, gid: number): Promise<void>;
  lchown(target: PathArg, uid: number, gid: number): Promise<void>;
  truncate(target: PathArg, len?: number): Promise<void>;
  utimes(target: PathArg, atime: unknown, mtime: unknown): Promise<void>;
  lutimes(target: PathArg, atime: unknown, mtime: unknown): Promise<void>;
  glob(
    pattern: string | string[],
    opts?: GlobOptions,
  ): AsyncIterable<string | Dirent>;
  open(target: PathArg, flags?: string | number, mode?: number | string): Promise<FileHandle>;
  constants: FsConstantsShape;
}

export interface FsBridge {
  __openFileHandleSync(target: PathArg): VolumeFileHandle;
  readFileSync(target: PathArg): Buffer;
  readFileSync(target: PathArg, enc: BufferEncoding): string;
  readFileSync(target: PathArg, opts: { encoding: BufferEncoding }): string;
  readFileSync(target: PathArg, opts: { encoding?: null }): Buffer;
  readFileSync(
    target: PathArg,
    encOrOpts?: string | { encoding?: string | null },
  ): Buffer | string;
  writeFileSync(
    target: PathArg,
    data: string | Uint8Array,
    opts?: WriteFileOptions | string,
  ): void;
  appendFileSync(target: PathArg, data: string | Uint8Array): void;
  existsSync(target: PathArg): boolean;
  mkdirSync(
    target: PathArg,
    opts?: { recursive?: boolean; mode?: number },
  ): string | undefined;
  readdirSync(target: PathArg): string[];
  readdirSync(target: PathArg, opts: { withFileTypes: true; recursive?: boolean }): Dirent[];
  readdirSync(
    target: PathArg,
    opts?: { withFileTypes?: boolean; encoding?: string; recursive?: boolean } | string,
  ): string[] | Buffer[] | Dirent[];
  statSync(target: PathArg, opts?: StatOptions): FileStat | undefined;
  lstatSync(target: PathArg, opts?: StatOptions): FileStat | undefined;
  fstatSync(fd: number, opts?: StatOptions): FileStat | undefined;
  unlinkSync(target: PathArg): void;
  rmdirSync(target: PathArg): void;
  renameSync(src: PathArg, dest: PathArg): void;
  realpathSync: ((target: PathArg) => string) & {
    native: (target: PathArg) => string;
  };
  accessSync(target: PathArg, mode?: number): void;
  copyFileSync(src: PathArg, dest: PathArg, mode?: number): void;
  symlinkSync(target: PathArg, path: PathArg, type?: string): void;
  readlinkSync(target: PathArg): string;
  linkSync(existingPath: PathArg, newPath: PathArg): void;
  chmodSync(target: PathArg, mode: number): void;
  chownSync(target: PathArg, uid: number, gid: number): void;
  truncateSync(target: PathArg, len?: number): void;
  lchownSync(target: PathArg, uid: number, gid: number): void;
  lutimesSync(target: PathArg, atime: unknown, mtime: unknown): void;
  futimesSync(fd: number, atime: unknown, mtime: unknown): void;
  fchownSync(fd: number, uid: number, gid: number): void;
  fchmodSync(fd: number, mode: number): void;
  openSync(target: PathArg, flags?: string | number | null, mode?: number | string): number;
  closeSync(fd: number): void;
  readSync(fd: number, buffer: View, offset?: number | null, length?: number, position?: number | bigint | null): number;
  readSync(fd: number, buffer: View, options?: TransferOptions): number;
  writeSync(fd: number, buffer: View, offset?: number | null, length?: number | null, position?: number | null): number;
  writeSync(fd: number, text: string, position?: number | null, encoding?: string | null): number;
  writevSync(fd: number, buffers: View[], position?: number | null): number;
  ftruncateSync(fd: number, len?: number): void;
  fsyncSync(fd: number): void;
  fdatasyncSync(fd: number): void;
  mkdtempSync(prefix: string): string;
  rmSync(target: string, opts?: RmOptions): void;
  opendirSync(target: unknown): Dir;
  watchFile(
    filename: unknown,
    optsOrListener?: unknown,
    listener?: unknown,
  ): StatWatcher;
  unwatchFile(filename: unknown, listener?: unknown): void;
  watch(
    filename: string,
    opts?: { persistent?: boolean; recursive?: boolean },
    listener?: WatchCallback,
  ): FileWatchHandle;
  watch(filename: string, listener?: WatchCallback): FileWatchHandle;
  readFile(
    target: string,
    cb: (err: Error | null, data?: Uint8Array) => void,
  ): void;
  readFile(
    target: string,
    opts: { encoding: string },
    cb: (err: Error | null, data?: string) => void,
  ): void;
  writeFile(
    target: string,
    data: string | Uint8Array,
    cb: (err: Error | null) => void,
  ): void;
  appendFile(
    target: string,
    data: string | Uint8Array,
    cb: (err: Error | null) => void,
  ): void;
  stat(target: string, cb: (err: Error | null, stats?: FileStat) => void): void;
  lstat(
    target: string,
    cb: (err: Error | null, stats?: FileStat) => void,
  ): void;
  readdir(
    target: string,
    cb: (err: Error | null, entries?: string[]) => void,
  ): void;
  readdir(
    target: string,
    opts: { withFileTypes?: boolean; encoding?: string; recursive?: boolean } | string,
    cb: (err: Error | null, entries?: string[] | Buffer[] | Dirent[]) => void,
  ): void;
  mkdir(
    target: string,
    opts: { recursive?: boolean },
    cb: (err: Error | null) => void,
  ): void;
  unlink(target: string, cb: (err: Error | null) => void): void;
  rmdir(target: string, cb: (err: Error | null) => void): void;
  rename(oldPath: string, newPath: string, cb: (err: Error | null) => void): void;
  copyFile(src: PathArg, dest: PathArg, cb: (err: Error | null) => void): void;
  copyFile(src: PathArg, dest: PathArg, mode: number, cb: (err: Error | null) => void): void;
  rm(target: PathArg, cb: (err: Error | null) => void): void;
  rm(target: PathArg, opts: RmOptions, cb: (err: Error | null) => void): void;
  Stats: typeof Stats;
  Dirent: typeof Dirent;
  Dir: typeof Dir;
  realpath(
    target: string,
    cb: (err: Error | null, resolved?: string) => void,
  ): void;
  access(target: string, cb: (err: Error | null) => void): void;
  access(target: string, mode: number, cb: (err: Error | null) => void): void;
  symlink(target: string, path: string, cb: (err: Error | null) => void): void;
  symlink(
    target: string,
    path: string,
    type: string,
    cb: (err: Error | null) => void,
  ): void;
  readlink(
    target: string,
    cb: (err: Error | null, linkTarget?: string) => void,
  ): void;
  link(
    existingPath: string,
    newPath: string,
    cb: (err: Error | null) => void,
  ): void;
  chmod(target: string, mode: number, cb: (err: Error | null) => void): void;
  chown(
    target: string,
    uid: number,
    gid: number,
    cb: (err: Error | null) => void,
  ): void;
  open(target: string, callback: Callback<[fd: number]>): void;
  open(target: string, flags: string | number, callback: Callback<[fd: number]>): void;
  open(target: string, flags: string | number, mode: number, callback: Callback<[fd: number]>): void;
  close(fd: number, callback?: Callback): void;
  read(fd: number, callback: Callback<[bytesRead: number, buffer: View]>): void;
  read(fd: number, options: View | TransferOptions, callback: Callback<[bytesRead: number, buffer: View]>): void;
  read(fd: number, buffer: View, options: TransferOptions, callback: Callback<[bytesRead: number, buffer: View]>): void;
  read(fd: number, buffer: View, offset: number, length: number, position: number | bigint | null, callback: Callback<[bytesRead: number, buffer: View]>): void;
  write(fd: number, data: View | string, ...rest: unknown[]): void;
  writev(fd: number, buffers: View[], ...rest: unknown[]): void;
  fstat(fd: number, ...rest: unknown[]): void;
  futimes(fd: number, atime: unknown, mtime: unknown, callback: Callback): void;
  fchmod(fd: number, mode: number | string, callback: Callback): void;
  fchown(fd: number, uid: number, gid: number, callback: Callback): void;
  createReadStream(target: unknown, options?: ReadStreamOptions | string): ReadStream;
  createWriteStream(target: unknown, options?: WriteStreamOptions | string): WriteStream;
  ReadStream: new (path?: unknown, options?: ReadStreamOptions | string) => ReadStream;
  WriteStream: new (path?: unknown, options?: WriteStreamOptions | string) => WriteStream;
  cpSync(src: unknown, dest: unknown, opts?: CpOptions): void;
  cp(src: unknown, dest: unknown, optsOrCb?: unknown, cb?: (err: Error | null) => void): void;
  readvSync(fd: number, buffers: ArrayBufferView[], pos?: number | null): number;
  readv(fd: number, buffers: ArrayBufferView[], posOrCb?: unknown, cb?: unknown): void;
  globSync(pattern: string | string[], opts?: GlobOptions): string[] | Dirent[];
  glob(pattern: string | string[], optsOrCb?: unknown, cb?: unknown): void;
  statfsSync(target: unknown, opts?: unknown): StatFs;
  statfs(target: unknown, optsOrCb?: unknown, cb?: unknown): void;
  openAsBlob(target: unknown, opts?: { type?: string }): Promise<Blob>;
  exists(target: unknown, cb: (exists: boolean) => void): void;
  lchmodSync(target: unknown, mode: number): void;
  lchmod(target: unknown, mode: number, cb: (err: Error | null) => void): void;
  fdatasync(fd: number, cb: (err: Error | null) => void): void;
  fsync(fd: number, cb: (err: Error | null) => void): void;
  ftruncate(fd: number, lenOrCb?: unknown, cb?: unknown): void;
  truncate(target: unknown, lenOrCb?: unknown, cb?: unknown): void;
  mkdtemp(prefix: string, optsOrCb?: unknown, cb?: unknown): void;
  StatFs: typeof StatFs;
  StatWatcher: typeof StatWatcher;
  promises: FsPromisesShape;
  constants: FsConstantsShape;
}

// matches an RFC-3986 URI scheme prefix. data:/blob: dont have // so we
// just detect "<scheme>:" since thats all we ever see leak into fs paths.
const URL_SCHEME_RE = /^[a-z][a-z0-9+\-.]*:/i;

/** (not in Node, which only takes strings, bytes and URLs) */
const describesPath = (target: object): boolean =>
  !Array.isArray(target) && typeof target.toString === "function" && target.toString !== Object.prototype.toString;

function resolvePath(target: unknown, cwdFn?: () => string, name = "path"): string {
  let p: string;

  if (typeof target === "string") {
    p = target;
  } else if (
    target instanceof URL ||
    // cross-realm URL objects fail instanceof, so duck-type check
    (target && typeof target === "object" &&
      typeof (target as any).protocol === "string" &&
      typeof (target as any).pathname === "string")
  ) {
    const url = target as { protocol: string; pathname: string };
    if (url.protocol !== "file:") {
      throw nodeError(TypeError, "ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
    }
    if ((url as { hostname?: string }).hostname) {
      throw nodeError(TypeError, "ERR_INVALID_FILE_URL_HOST", 'File URL host must be "localhost" or empty on linux');
    }
    if (/%2f/i.test(url.pathname)) {
      throw nodeError(TypeError, "ERR_INVALID_FILE_URL_PATH", "File URL path must not include encoded / characters");
    }
    p = decodeURIComponent(url.pathname);
  } else if (target instanceof Uint8Array) {
    p = Buffer.from(target.buffer as ArrayBuffer, target.byteOffset, target.length).toString();
  } else if (target && typeof target === "object" && describesPath(target)) {
    p = String(target);
  } else {
    throw invalidArgType(name, "of type string or an instance of Buffer or URL", target);
  }
  if (p.includes("\0")) {
    throw invalidArgValue(name, target, "must be a string, Uint8Array, or URL without null bytes");
  }

  // url polyfill in src/polyfills/url.ts auto-roots relative URLs at
  // "http://localhost" so jiti / tailwind / postcss can hand us strings
  // like "http://localhost/app/foo.js" via fs.statSync. without stripping
  // we'd get nonsense like "/app/http://localhost/app/foo.js".
  if (URL_SCHEME_RE.test(p)) {
    try {
      const u = new globalThis.URL(p);
      if (u.protocol === "file:" || u.protocol === "http:" || u.protocol === "https:") {
        p = decodeURIComponent(u.pathname) || p;
      }
    } catch {}
  }

  if (!p.startsWith("/") && cwdFn) {
    const cwd = cwdFn();
    p = cwd.endsWith("/") ? cwd + p : cwd + "/" + p;
  }

  return p;
}

/** Key of the fs bridge's proxy helpers (a symbol, so user code never meets them). */
export const FS_PROXY_INTERNALS = Symbol.for("nodepod.fsProxyInternals");

export function buildFileSystemBridge(
  volume: MemoryVolume,
  getCwd?: () => string,
): FsBridge {
  // each bridge has its own open files, like a process
  const files = new OpenFiles(volume);
  const abs = (target: unknown, name?: string) => resolvePath(target, getCwd, name);

  const fsConst: FsConstantsShape = Object.assign(Object.create(null), FS_CONSTANTS);

  // Helper to build Dirent array from directory entries
  function toDirents(dirPath: string, names: string[]): Dirent[] {
    // every entry's kind from one lookup of the directory, not an lstat
    // (and a stat object) per entry
    const kinds = typeof volume.childKindsSync === "function"
      ? volume.childKindsSync(dirPath, names)
      : null;
    return names.map((name, i) => {
      const kind = kinds ? kinds[i] : null;
      if (kind !== null) {
        return new Dirent(name, kind === "directory" ? UV_DIRENT.DIR : kind === "symlink" ? UV_DIRENT.LINK : UV_DIRENT.FILE, dirPath);
      }
      const full = dirPath.endsWith("/")
        ? dirPath + name
        : dirPath + "/" + name;
      let type: number = UV_DIRENT.FILE;
      try {
        const st = volume.lstatSync(full);
        if (st.isSymbolicLink()) type = UV_DIRENT.LINK;
        else if (st.isDirectory()) type = UV_DIRENT.DIR;
      } catch {
        // gone since it was listed
      }
      return new Dirent(name, type, dirPath);
    });
  }

  function runStat(fn: () => FileStat, opts?: StatOptions): FileStat | undefined {
    try {
      const stats = fn();
      return opts?.bigint ? (new BigIntStats(stats) as unknown as FileStat) : stats;
    } catch (err) {
      if (opts?.throwIfNoEntry === false && (err as { code?: string }).code === "ENOENT") return undefined;
      throw err;
    }
  }

  function decodeBytes(raw: Uint8Array, encoding?: string | null): Buffer | string {
    if (!encoding || encoding === "buffer") return Buffer.from(raw) as Buffer;
    // decoding never writes: a view over the stored bytes, not a copy
    return Buffer.from(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength).toString(encoding as BufferEncoding);
  }

  /** All of a file, or what is left of an open one. */
  function readWhole(target: unknown, given: unknown, readStored: (path: string) => Uint8Array): Buffer | string {
    const { encoding, flag } = toFileOptions(given);
    if (isDescriptor(target)) return decodeBytes(files.readAll(target), encoding);
    const path = abs(target);
    const flags = parseOpenFlags(flag ?? "r", "options.flag");
    if (flags === fsConst.O_RDONLY && !isDevice(path)) return decodeBytes(readStored(path), encoding);
    const fd = files.open(path, flags, DEFAULT_MODE);
    try {
      return decodeBytes(files.readAll(fd), encoding);
    } finally {
      files.close(fd);
    }
  }

  function writeWhole(target: unknown, data: unknown, given: unknown, defaultFlag: "w" | "a"): void {
    const { encoding, mode, flag, flush } = toFileOptions(given);
    if (flush != null) requireBoolean(flush, "options.flush");
    const bytes = toContent(data, encoding);
    if (isDescriptor(target)) {
      files.write(target, bytes, null);
      return;
    }
    const path = abs(target);
    const permissions = parseFileMode(mode, "mode", DEFAULT_MODE);
    const flags = parseOpenFlags(flag || defaultFlag);
    if (flags === WRITE_ANEW && permissions === DEFAULT_MODE && !isDevice(path)) {
      makeParent(volume, path);
      // the volume keeps the bytes: those of a string are new, others belong to the program
      const isNew = typeof data === "string";
      volume.writeFileSync(path, isNew ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) : new Uint8Array(bytes));
      return;
    }
    const fd = files.open(path, flags, permissions);
    try {
      files.write(fd, bytes, null);
    } finally {
      files.close(fd);
    }
  }

  function toOwner(uid: unknown, gid: unknown, now: () => FileStat): [uid: number, gid: number] {
    const given = [parseOwner(uid, "uid"), parseOwner(gid, "gid")];
    return [given[0] ?? now().uid, given[1] ?? now().gid];
  }

  function requireLength(length: unknown): number {
    requireInteger(length, "len");
    return Math.max(0, length);
  }

  // readdir's result for every API form. With `recursive` (Node 20+), names
  // are paths relative to dirPath in breadth-first order and Dirents carry
  // their own parentPath; symlinked directories are listed, not followed.
  function readdirResult(
    dirPath: string,
    o?: { withFileTypes?: boolean; encoding?: string; recursive?: boolean },
  ): string[] | Buffer[] | Dirent[] {
    if (!o?.recursive) {
      const names = volume.readdirSync(dirPath);
      return o?.withFileTypes ? toDirents(dirPath, names) : encodeReaddirNames(names, o?.encoding);
    }
    const dirents: Dirent[] = [];
    const relNames: string[] = [];
    const queue: Array<[string, string]> = [[dirPath, ""]];
    for (let i = 0; i < queue.length; i++) {
      const [dir, rel] = queue[i];
      for (const d of toDirents(dir, volume.readdirSync(dir))) {
        const relName = rel ? rel + "/" + d.name : d.name;
        if (o.withFileTypes) dirents.push(d);
        else relNames.push(relName);
        if (d.isDirectory()) {
          queue.push([dir.endsWith("/") ? dir + d.name : dir + "/" + d.name, relName]);
        }
      }
    }
    return o.withFileTypes ? dirents : encodeReaddirNames(relNames, o.encoding);
  }

  function encodeReaddirNames(names: string[], encoding?: string): string[] | Buffer[] {
    if (encoding === "buffer") {
      return names.map((n) => Buffer.from(n) as unknown as Buffer);
    }
    if (!encoding || encoding === "utf8" || encoding === "utf-8") return names;
    return names.map((n) => Buffer.from(n).toString(encoding as BufferEncoding));
  }

  function expandBraces(pat: string): string[] {
    const m = pat.match(/^([^{]*)\{([^}]+)\}(.*)$/);
    if (!m) return [pat];
    const prefix = m[1], alts = m[2].split(","), suffix = m[3];
    const result: string[] = [];
    for (const alt of alts) result.push(...expandBraces(prefix + alt + suffix));
    return result;
  }

  function globToRegex(pat: string): RegExp {
    let re = "";
    let i = 0;
    while (i < pat.length) {
      const ch = pat[i];
      if (ch === "*" && pat[i + 1] === "*") {
        if (pat[i + 2] === "/") { re += "(?:.+/)?"; i += 3; }
        else { re += ".*"; i += 2; }
      } else if (ch === "*") { re += "[^/]*"; i++; }
      else if (ch === "?") { re += "[^/]"; i++; }
      else if (ch === "[") {
        let j = i + 1;
        if (j < pat.length && (pat[j] === "!" || pat[j] === "^")) j++;
        if (j < pat.length && pat[j] === "]") j++;
        while (j < pat.length && pat[j] !== "]") j++;
        if (j >= pat.length) { re += "\\["; i++; }
        else {
          let cls = pat.slice(i + 1, j);
          if (cls.startsWith("!") || cls.startsWith("^")) cls = "^" + cls.slice(1);
          re += "[" + cls.replace(/\\/g, "\\\\") + "]";
          i = j + 1;
        }
      } else if (".()^$|+{}".includes(ch)) { re += "\\" + ch; i++; }
      else { re += ch; i++; }
    }
    return new RegExp("^" + re + "$");
  }

  function matchGlob(
    pattern: string | string[],
    opts?: GlobOptions,
  ): string[] | Dirent[] {
    const patterns = Array.isArray(pattern) ? pattern : [pattern];
    const cwd = opts?.cwd ? abs(opts.cwd) : (getCwd ? getCwd() : "/");
    const exclude = opts?.exclude;
    const regexes: RegExp[] = [];
    for (const p of patterns) {
      for (const expanded of expandBraces(p)) regexes.push(globToRegex(expanded));
    }
    let excludeFn: ((p: string) => boolean) | null = null;
    if (typeof exclude === "function") excludeFn = exclude;
    else if (Array.isArray(exclude) && exclude.length > 0) {
      const exRegexes: RegExp[] = [];
      for (const ep of exclude) {
        for (const expanded of expandBraces(ep)) exRegexes.push(globToRegex(expanded));
      }
      excludeFn = (p: string) => exRegexes.some((r) => r.test(p));
    }
    const results: string[] = [];
    function walk(dir: string, base: string): void {
      let entries: string[];
      try { entries = volume.readdirSync(dir); } catch { return; }
      for (const name of entries) {
        const full = dir.endsWith("/") ? dir + name : dir + "/" + name;
        const rel = base ? base + "/" + name : name;
        let isDir = false;
        try { isDir = volume.lstatSync(full).isDirectory(); } catch {}
        if (isDir) {
          if (regexes.some((r) => r.test(rel))) results.push(rel);
          walk(full, rel);
        } else {
          results.push(rel);
        }
      }
    }
    walk(cwd, "");
    const matched = results.filter((f) => {
      if (excludeFn && excludeFn(f)) return false;
      return regexes.some((r) => r.test(f));
    });
    if (opts?.withFileTypes) {
      return matched.map((rel) => {
        const full = cwd.endsWith("/") ? cwd + rel : cwd + "/" + rel;
        const parent = full.substring(0, full.lastIndexOf("/")) || "/";
        const name = rel.includes("/") ? rel.slice(rel.lastIndexOf("/") + 1) : rel;
        return toDirents(parent, [name])[0];
      });
    }
    return matched;
  }

  // watchFile polling state (per bridge / volume)
  type WatchFileEntry = {
    watcher: StatWatcher;
    listeners: Set<(curr: FileStat, prev: FileStat) => void>;
    prev?: FileStat;
    interval: number;
  };
  const watchFileMap = new Map<string, WatchFileEntry>();

  function pollWatchFile(path: string, entry: WatchFileEntry): void {
    let curr: FileStat | undefined;
    try {
      curr = volume.statSync(path);
    } catch {
      curr = undefined;
    }
    const prev = entry.prev;
    if (curr && prev) {
      if (
        curr.mtimeMs !== prev.mtimeMs ||
        curr.size !== prev.size ||
        curr.ino !== prev.ino
      ) {
        for (const listener of entry.listeners) {
          try { listener(curr, prev); } catch { /* ignore */ }
        }
        entry.watcher.emit("change", curr, prev);
      }
    }
    entry.prev = curr;
  }

  // readFileSync's bytes as stored (not a copy: callers must not write to
  // them), with its .wasm asset handling
  function readStoredBytes(target: unknown): Uint8Array {
    const p = abs(target);
    const wasmPath =
      p.endsWith(".wasm") && p.includes("/node_modules/")
        ? resolveWasmAssetPath(volume, p)
        : p;

    try {
      const raw = volume.readFileSync(wasmPath);
      // Synchronous WASM loaders compile immediately after this read. Starting
      // an asynchronous warm-up here retained another full binary and could
      // compile it again before that loader's constructor reached the cache.
      return raw;
    } catch (err: any) {
      // .wasm under node_modules missing from the VFS (e.g. >15MB binary
      // that skipped extraction): kick an async CDN prefetch so a retry
      // succeeds, but never block this thread with a sync download.
      if (
        err?.code === "ENOENT" &&
        p.endsWith(".wasm") &&
        p.includes("/node_modules/")
      ) {
        console.warn(
          `[nodepod] ${p} not in VFS — fetching from CDN in the background; the next read will succeed once it lands`,
        );
        prefetchWasmFromCdn(volume, wasmPath).catch(() => {});
      }
      throw err;
    }
  }

  const bridge = {
    __openFileHandleSync(target: PathArg): VolumeFileHandle {
      return volume.openFileHandleSync(abs(target));
    },

    // ---- By path ----

    readFileSync(target: unknown, options?: unknown): Buffer | string {
      return readWhole(target, options, readStoredBytes);
    },

    writeFileSync(target: unknown, data: unknown, options?: unknown): void {
      writeWhole(target, data, options, "w");
    },

    appendFileSync(target: unknown, data: unknown, options?: unknown): void {
      writeWhole(target, data, options, "a");
    },

    existsSync(target: unknown): boolean {
      try {
        return volume.existsSync(abs(target));
      } catch {
        return false;
      }
    },

    accessSync(target: unknown, mode?: number | null): void {
      const path = abs(target);
      if (mode != null) requireInteger(mode, "mode", 0, 7);
      volume.accessSync(path, mode ?? 0);
    },

    statSync(target: unknown, opts?: StatOptions): FileStat | undefined {
      const p = abs(target);
      // probing callers (vite's tryStatSync, resolvers) mostly miss: answer
      // those without constructing and unwinding an ENOENT error
      if (opts?.throwIfNoEntry === false && !volume.existsSync(p)) return undefined;
      return runStat(() => volume.statSync(p), opts);
    },

    lstatSync(target: unknown, opts?: StatOptions): FileStat | undefined {
      return runStat(() => volume.lstatSync(abs(target)), opts);
    },

    statfsSync(target: unknown, options?: { bigint?: boolean }): StatFs {
      volume.statSync(abs(target));
      const stats = new StatFs();
      if (!options?.bigint) return stats;
      return Object.assign(stats, Object.fromEntries(Object.entries(stats).map(([name, value]) => [name, BigInt(value)])));
    },

    readdirSync(
      target: unknown,
      opts?: { withFileTypes?: boolean; encoding?: string; recursive?: boolean } | string,
    ): string[] | Buffer[] | Dirent[] {
      return readdirResult(abs(target), toFileOptions(opts) as { withFileTypes?: boolean; encoding?: string; recursive?: boolean });
    },

    opendirSync(target: unknown, options?: unknown): Dir {
      const p = abs(target);
      toFileOptions(options);
      return new Dir(p, toDirents(p, volume.readdirSync(p)));
    },

    globSync(pattern: string | string[], opts?: GlobOptions): string[] | Dirent[] {
      return matchGlob(pattern, opts);
    },

    mkdirSync(target: unknown, options?: { recursive?: boolean; mode?: number | string } | number | string): string | undefined {
      const { recursive, mode } = typeof options === "object" && options !== null ? options : { mode: options };
      const path = abs(target);
      if (recursive !== undefined) requireBoolean(recursive, "options.recursive");
      return volume.mkdirSync(path, {
        recursive,
        mode: mode === undefined ? undefined : parseFileMode(mode, typeof options === "object" ? "options.mode" : "mode"),
      });
    },

    mkdtempSync(prefix: unknown, options?: unknown): string | Buffer {
      const { encoding } = toFileOptions(options);
      const p = abs(prefix, "prefix");
      const rand = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
      volume.mkdirSync(p + rand, { recursive: true });
      return encodeReaddirNames([(typeof prefix === "string" ? prefix : p) + rand], encoding ?? undefined)[0];
    },

    rmdirSync(target: unknown, options?: RmOptions): void {
      const p = abs(target);
      if (options?.recursive && volume.kindSync(p) === "directory") bridge.rmSync(p, options);
      else volume.rmdirSync(p);
    },

    rmSync(target: unknown, opts?: RmOptions): void {
      // (nothing is ever in use: there's no need to try again, whatever maxRetries says)
      const p = abs(target);
      if (opts?.recursive !== undefined) requireBoolean(opts.recursive, "options.recursive");
      if (opts?.force !== undefined) requireBoolean(opts.force, "options.force");
      let stats: FileStat;
      try {
        // (a link is removed itself, not what it points to)
        stats = volume.lstatSync(p);
      } catch (error) {
        if (opts?.force && (error as { code?: string }).code === "ENOENT") return;
        throw error;
      }
      if (!stats.isDirectory()) volume.unlinkSync(p);
      else if (opts?.recursive) volume.removeTreeSync(p);
      else {
        const error = makeSystemError("EISDIR", "rm", p);
        error.code = "ERR_FS_EISDIR";
        error.message = `Path is a directory: rm returned EISDIR (is a directory) ${p}`;
        throw error;
      }
    },

    unlinkSync(target: unknown): void {
      volume.unlinkSync(abs(target));
    },

    renameSync(src: unknown, dest: unknown): void {
      volume.renameSync(abs(src, "oldPath"), abs(dest, "newPath"));
    },

    copyFileSync(src: unknown, dest: unknown, mode?: number | null): void {
      const from = abs(src, "src");
      const to = abs(dest, "dest");
      if (mode != null) requireInteger(mode, "mode", 0, 7);
      volume.copyFileSync(from, to, mode ?? 0);
    },

    cpSync(
      src: unknown,
      dest: unknown,
      opts?: CpOptions,
    ): void {
      const srcPath = abs(src, "src");
      const destPath = abs(dest, "dest");
      if (opts?.filter && !opts.filter(srcPath, destPath)) return;

      const dereference = opts?.dereference === true;
      const lst = dereference ? volume.statSync(srcPath) : volume.lstatSync(srcPath);

      if (lst.isSymbolicLink() && !dereference) {
        let target = volume.readlinkSync(srcPath);
        if (!opts?.verbatimSymlinks && !target.startsWith("/")) {
          // keep relative target as-is (Node default for verbatimSymlinks false still
          // stores the string; we preserve the readlink result)
        }
        const parent = destPath.substring(0, destPath.lastIndexOf("/")) || "/";
        if (!volume.existsSync(parent)) volume.mkdirSync(parent, { recursive: true });
        if (volume.existsSync(destPath)) {
          if (opts?.errorOnExist) {
            const err = new Error(
              `EEXIST: file already exists, cp '${srcPath}' -> '${destPath}'`,
            ) as Error & { code: string };
            err.code = "EEXIST";
            throw err;
          }
          if (opts?.force === false) return;
          try { volume.unlinkSync(destPath); } catch { /* ignore */ }
        }
        volume.symlinkSync(target, destPath);
        if (opts?.preserveTimestamps) {
          volume.lutimesSync(destPath, lst.atime, lst.mtime);
        }
        return;
      }

      const st = dereference ? lst : volume.statSync(srcPath);
      if (st.isDirectory()) {
        if (!opts?.recursive) {
          const err = new Error(
            `EISDIR: illegal operation on a directory, cp '${srcPath}' -> '${destPath}'`,
          ) as Error & { code: string };
          err.code = "EISDIR";
          throw err;
        }
        if (!volume.existsSync(destPath)) {
          volume.mkdirSync(destPath, { recursive: true });
        }
        const children = volume.readdirSync(srcPath);
        for (const child of children) {
          const childSrc = srcPath.endsWith("/") ? srcPath + child : srcPath + "/" + child;
          const childDest = destPath.endsWith("/") ? destPath + child : destPath + "/" + child;
          bridge.cpSync(childSrc, childDest, opts);
        }
        if (opts?.preserveTimestamps) {
          volume.utimesSync(destPath, st.atime, st.mtime);
        }
      } else {
        if (opts?.errorOnExist && volume.existsSync(destPath)) {
          const err = new Error(
            `EEXIST: file already exists, cp '${srcPath}' -> '${destPath}'`,
          ) as Error & { code: string };
          err.code = "EEXIST";
          throw err;
        }
        if (opts?.force === false && volume.existsSync(destPath)) return;
        const parent = destPath.substring(0, destPath.lastIndexOf("/")) || "/";
        if (!volume.existsSync(parent)) {
          volume.mkdirSync(parent, { recursive: true });
        }
        volume.copyFileSync(srcPath, destPath, opts?.mode ?? 0);
        if (opts?.preserveTimestamps) {
          volume.utimesSync(destPath, st.atime, st.mtime);
        }
      }
    },

    linkSync(existingPath: unknown, newPath: unknown): void {
      volume.linkSync(abs(existingPath, "existingPath"), abs(newPath, "newPath"));
    },

    symlinkSync(target: unknown, path: unknown, type?: string): void {
      if (type != null && !SYMLINK_TYPES.includes(type)) {
        const message = `Symlink type must be one of "dir", "file", or "junction". Received "${type}"`;
        throw nodeError(Error, "ERR_FS_INVALID_SYMLINK_TYPE", message);
      }
      // (a relative target stays as it is)
      volume.symlinkSync(resolvePath(target, undefined, "target"), abs(path), type ?? undefined);
    },

    readlinkSync(target: unknown, options?: unknown): string | Buffer {
      const { encoding } = toFileOptions(options);
      return encodeReaddirNames([volume.readlinkSync(abs(target))], encoding ?? undefined)[0];
    },

    realpathSync(target: unknown, options?: unknown): string | Buffer {
      const { encoding } = toFileOptions(options);
      return encodeReaddirNames([volume.realpathSync(abs(target))], encoding ?? undefined)[0];
    },

    chmodSync(target: unknown, mode: number | string): void {
      volume.chmodSync(abs(target), parseFileMode(mode));
    },

    lchmodSync(target: unknown, mode: number | string): void {
      volume.lchmodSync(abs(target), parseFileMode(mode));
    },

    chownSync(target: unknown, uid: unknown, gid: unknown): void {
      const path = abs(target);
      volume.chownSync(path, ...toOwner(uid, gid, () => volume.statSync(path)));
    },

    lchownSync(target: unknown, uid: unknown, gid: unknown): void {
      const path = abs(target);
      volume.lchownSync(path, ...toOwner(uid, gid, () => volume.lstatSync(path)));
    },

    utimesSync(target: unknown, atime: unknown, mtime: unknown): void {
      volume.utimesSync(abs(target), parseFileTime(atime, "atime"), parseFileTime(mtime, "mtime"));
    },

    lutimesSync(target: unknown, atime: unknown, mtime: unknown): void {
      volume.lutimesSync(abs(target), parseFileTime(atime, "atime"), parseFileTime(mtime, "mtime"));
    },

    truncateSync(target: unknown, length: unknown = 0): void {
      if (isDescriptor(target)) files.truncate(target, requireLength(length));
      else volume.truncateSync(abs(target), requireLength(length));
    },

    // ---- Open files ----

    openSync(target: unknown, flags?: string | number | null, mode?: number | string): number {
      return files.open(abs(target), parseOpenFlags(flags), parseFileMode(mode, "mode", DEFAULT_MODE));
    },

    closeSync(fd: unknown): void {
      requireDescriptor(fd);
      files.close(fd);
    },

    readSync(fd: unknown, buffer: unknown, ...rest: unknown[]): number {
      requireDescriptor(fd);
      const [offset, length, position] = rest;
      const { bytes, position: at } = rest.length <= 1 || typeof offset === "object"
        ? toReadWith(offset, buffer ?? null)
        : toRead(buffer, offset, length, position);
      return bytes.length && files.read(fd, bytes, at);
    },

    readvSync(fd: unknown, buffers: unknown, position?: unknown): number {
      requireDescriptor(fd);
      requireBuffers(buffers);
      return files.readMany(fd, toBytes(buffers), somewhere(position));
    },

    writeSync(fd: unknown, data: unknown, offset?: unknown, length?: unknown, position?: unknown): number {
      requireDescriptor(fd);
      const { bytes, position: at } = toWrite(data, offset, length, position);
      return files.write(fd, bytes, at);
    },

    writevSync(fd: unknown, buffers: unknown, position?: unknown): number {
      requireDescriptor(fd);
      requireBuffers(buffers);
      return files.writeMany(fd, toBytes(buffers), somewhere(position));
    },

    fstatSync(fd: unknown, opts?: StatOptions): FileStat | undefined {
      requireDescriptor(fd);
      return runStat(() => files.stat(fd), opts);
    },

    ftruncateSync(fd: unknown, length: unknown = 0): void {
      requireDescriptor(fd);
      files.truncate(fd, requireLength(length));
    },

    fsyncSync(fd: unknown): void {
      requireDescriptor(fd);
      files.sync(fd);
    },

    fdatasyncSync(fd: unknown): void {
      requireDescriptor(fd);
      files.sync(fd, "fdatasync");
    },

    fchmodSync(fd: unknown, mode: number | string): void {
      requireDescriptor(fd);
      files.change(fd, { mode: parseFileMode(mode) }, "fchmod");
    },

    fchownSync(fd: unknown, uid: unknown, gid: unknown): void {
      requireDescriptor(fd);
      files.change(fd, { uid: parseOwner(uid, "uid"), gid: parseOwner(gid, "gid") }, "fchown");
    },

    futimesSync(fd: unknown, atime: unknown, mtime: unknown): void {
      requireDescriptor(fd);
      const change = { atimeMs: parseFileTime(atime, "atime") * 1000, mtimeMs: parseFileTime(mtime, "mtime") * 1000 };
      files.change(fd, change, "futimes");
    },

    // ---- With a callback that gets more than one result ----

    // (fd, buffer, offset, length, position, callback), (fd, buffer, options, callback),
    // (fd, options, callback) or (fd, buffer, callback) or (fd, callback)
    read(fd: unknown, ...args: unknown[]): void {
      requireDescriptor(fd);
      const callback = args.length <= 3 ? args.pop() : args[4];
      requireFunction(callback, "cb");
      const [first, offset, length, position] = args;
      let transfer: Transfer & { buffer: unknown };
      if (args.length > 3) transfer = { ...toRead(first, offset, length, position), buffer: first };
      else if (args.length === 2 || isView(first)) transfer = toReadWith(offset, first ?? null);
      else transfer = toReadWith(first);
      const { bytes, buffer, position: at } = transfer;
      answer(callback, () => [bytes.length && files.read(fd, bytes, at), buffer], [0, buffer]);
    },

    readv(fd: unknown, buffers: unknown, ...args: unknown[]): void {
      requireDescriptor(fd);
      requireBuffers(buffers);
      const callback = args.find((arg) => typeof arg === "function") ?? args[0];
      answer(callback, () => [files.readMany(fd, toBytes(buffers), somewhere(args[0])), buffers], [0, buffers]);
    },

    // (fd, buffer, offset?, length?, position?, callback), (fd, buffer, options, callback)
    // or (fd, text, position?, encoding?, callback)
    write(fd: unknown, data: unknown, ...args: unknown[]): void {
      requireDescriptor(fd);
      const at = args.findIndex((arg) => typeof arg === "function");
      const callback = at < 0 ? [...args].reverse().find(Boolean) : args[at];
      if (isView(data)) requireFunction(callback, "cb");
      const [offset, length, position] = at < 0 ? args : args.slice(0, at);
      const transfer = toWrite(data, offset, length, position);
      answer(callback, () => [files.write(fd, transfer.bytes, transfer.position), data], [0, data]);
    },

    writev(fd: unknown, buffers: unknown, ...args: unknown[]): void {
      requireDescriptor(fd);
      requireBuffers(buffers);
      const callback = args.find((arg) => typeof arg === "function") ?? args[0];
      answer(callback, () => [files.writeMany(fd, toBytes(buffers), somewhere(args[0])), buffers], [0, buffers]);
    },

    // ---- Other callbacks ----

    exists(target: unknown, callback: unknown): void {
      requireFunction(callback, "cb");
      const result = bridge.existsSync(target as PathArg);
      deferCallback(() => callback(result));
    },

    watch(
      filename: unknown,
      optsOrCb?: { persistent?: boolean; recursive?: boolean } | WatchCallback,
      cb?: WatchCallback,
    ): FileWatchHandle {
      const p = abs(filename, "filename");
      const inner = volume.watch(
        p,
        optsOrCb as { persistent?: boolean; recursive?: boolean },
        cb,
      );
      // hold a Handle for the loop and wrap close() to release it. ref/unref
      // mirror node's FSWatcher API so watcher.unref() lets the process exit
      // without having to close the watcher first.
      const elHandle = getRegistry().register("FSWatcher");
      const origClose = inner.close?.bind(inner);
      if (origClose) {
        inner.close = () => {
          origClose();
          elHandle.close();
        };
      }
      (inner as any).ref = () => {
        elHandle.ref();
        return inner;
      };
      (inner as any).unref = () => {
        elHandle.unref();
        return inner;
      };
      return inner;
    },

    watchFile(
      filename: unknown,
      optsOrListener?:
        | { interval?: number; persistent?: boolean }
        | ((curr: FileStat, prev: FileStat) => void),
      listener?: (curr: FileStat, prev: FileStat) => void,
    ): StatWatcher {
      const p = abs(filename, "filename");
      const opts =
        typeof optsOrListener === "function" ? undefined : optsOrListener;
      const cb =
        typeof optsOrListener === "function" ? optsOrListener : listener;
      const interval = opts?.interval ?? 5007;
      let entry = watchFileMap.get(p);
      if (!entry) {
        const watcher = new StatWatcher();
        entry = {
          watcher,
          listeners: new Set(),
          interval,
          prev: (() => {
            try { return volume.statSync(p); } catch { return undefined; }
          })(),
        };
        watchFileMap.set(p, entry);
        watcher.start(p, opts?.persistent !== false, interval, () => {
          const e = watchFileMap.get(p);
          if (e) pollWatchFile(p, e);
        });
      }
      if (cb) {
        entry.listeners.add(cb);
        entry.watcher.on("change", cb as (...args: unknown[]) => void);
      }
      return entry.watcher;
    },

    unwatchFile(
      filename: unknown,
      listener?: (curr: FileStat, prev: FileStat) => void,
    ): void {
      const p = abs(filename, "filename");
      const entry = watchFileMap.get(p);
      if (!entry) return;
      if (listener) {
        entry.listeners.delete(listener);
        entry.watcher.removeListener("change", listener as (...args: unknown[]) => void);
      } else {
        entry.listeners.clear();
        entry.watcher.removeAllListeners("change");
      }
      if (entry.listeners.size === 0) {
        entry.watcher.stop();
        watchFileMap.delete(p);
      }
    },

    // ---- Classes ----

    Stats,
    Dirent,
    Dir,
    StatFs: StatFs as any,
    StatWatcher: StatWatcher as any,

    // (functions and not methods: there are programs that use `new`)
    createReadStream: function (target: unknown, options?: ReadStreamOptions | string): ReadStream {
      return new bridge.ReadStream(target, options);
    },

    createWriteStream: function (target: unknown, options?: WriteStreamOptions | string): WriteStream {
      return new bridge.WriteStream(target, options);
    },

    openAsBlob(target: unknown, options?: { type?: string }): Promise<Blob> {
      return promised(() => new Blob([new Uint8Array(volume.readFileSync(abs(target)))], { type: options?.type || "" }));
    },

    _toUnixTimestamp: (time: unknown, name?: string): number => parseFileTime(time, name),

    constants: fsConst,
    F_OK: fsConst.F_OK,
    R_OK: fsConst.R_OK,
    W_OK: fsConst.W_OK,
    X_OK: fsConst.X_OK,
  } as unknown as FsBridge;

  const streams = createFileStreams(bridge as unknown as FileOperations, (path) => {
    const resolved = abs(path);
    return typeof path === "string" || path instanceof Uint8Array ? path : resolved;
  });
  Object.assign(bridge, streams, { FileReadStream: streams.ReadStream, FileWriteStream: streams.WriteStream });
  const handleAccess: FileAccess = {
    files,
    get ReadStream() {
      return bridge.ReadStream as any;
    },
    get WriteStream() {
      return bridge.WriteStream as any;
    },
  };

  // ---- Promises ----

  function writePromise(target: unknown, data: unknown, options: unknown, flag: "w" | "a"): Promise<void> {
    if (target instanceof FileHandle) return target.writeFile(data, options as FileOptions);
    if (!isIterable(data)) return promised(() => writeWhole(target, data, options, flag), options);
    return (async () => {
      const { mode, flag: given } = toFileOptions(options);
      const handle = new FileHandle(handleAccess, bridge.openSync(target as PathArg, given || flag, mode));
      try {
        await handle.writeFile(data, options as FileOptions);
      } finally {
        await handle.close();
      }
    })();
  }

  const promisesApi = {
    readFile(target: unknown, options?: unknown): Promise<Buffer | string> {
      if (target instanceof FileHandle) return target.readFile(options as FileOptions);
      const readStored = (path: string) => {
        const raw = volume.readFileSync(path);
        if (path.endsWith(".wasm")) precompileWasm(raw);
        return raw;
      };
      return promised(() => readWhole(target, options, readStored), options);
    },

    writeFile(target: unknown, data: unknown, options?: unknown): Promise<void> {
      return writePromise(target, data, options, "w");
    },

    appendFile(target: unknown, data: unknown, options?: unknown): Promise<void> {
      return writePromise(target, data, options, "a");
    },

    open(target: unknown, flags?: string | number, mode?: number | string): Promise<FileHandle> {
      return promised(() => new FileHandle(handleAccess, bridge.openSync(target as PathArg, flags, mode)));
    },

    glob(
      pattern: string | string[],
      opts?: GlobOptions,
    ): AsyncIterable<string | Dirent> {
      const matched = matchGlob(pattern, opts) as Array<string | Dirent>;
      return {
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            next() {
              if (i < matched.length) {
                return settledResolve({ value: matched[i++], done: false as const });
              }
              return settledResolve({ value: undefined as never, done: true as const });
            },
          };
        },
      };
    },

    watch(
      filename: unknown,
      opts?: { persistent?: boolean; recursive?: boolean; signal?: AbortSignal },
    ): AsyncIterable<{ eventType: string; filename: string | null }> {
      const p = abs(filename, "filename");
      const events: { eventType: string; filename: string | null }[] = [];
      let resolve: (() => void) | null = null;
      let closed = false;

      const handle = volume.watch(p, { persistent: opts?.persistent, recursive: opts?.recursive }, (event, name) => {
        events.push({ eventType: event, filename: name });
        if (resolve) { resolve(); resolve = null; }
      });

      // keeps the loop alive while the iterator is open. abort/return releases
      const elHandle = getRegistry().register("FSWatcher");
      const releaseAll = () => {
        if (closed) return;
        closed = true;
        handle.close();
        elHandle.close();
      };

      if (opts?.signal) {
        opts.signal.addEventListener("abort", () => { releaseAll(); if (resolve) { resolve(); resolve = null; } }, { once: true });
      }

      return {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<{ eventType: string; filename: string | null }>> {
              if (events.length > 0) {
                return settledResolve({ value: events.shift()!, done: false });
              }
              if (closed) return settledResolve({ value: undefined as any, done: true });
              return new Promise<IteratorResult<{ eventType: string; filename: string | null }>>((res) => {
                resolve = () => {
                  if (events.length > 0) res({ value: events.shift()!, done: false });
                  else res({ value: undefined as any, done: true });
                };
              });
            },
            return(): Promise<IteratorResult<{ eventType: string; filename: string | null }>> {
              releaseAll();
              return settledResolve({ value: undefined as any, done: true });
            },
          };
        },
      };
    },

    constants: fsConst,
  } as unknown as FsPromisesShape;
  bridge.promises = promisesApi;

  // fs.stat() and fs.promises.stat() do what fs.statSync() does
  const sync = { ...bridge } as unknown as Record<string, AnyFunction>;
  for (const name of [
    "access", "chmod", "chown", "copyFile", "cp", "lchmod", "lchown", "link", "lstat", "lutimes", "mkdir", "mkdtemp",
    "opendir", "readdir", "readlink", "realpath", "rename", "rm", "rmdir", "stat", "statfs", "symlink", "truncate",
    "unlink", "utimes",
  ]) {
    const run = sync[`${name}Sync`];
    // (only the synchronous forms can do without the file)
    const work: AnyFunction = name.endsWith("stat") ? (target, options) => run(target, { bigint: options?.bigint }) : run;
    addFunction(bridge, name, callbackForm(work));
    addFunction(promisesApi, name, (...args) => promised(() => work(...args)));
  }
  for (const name of [
    "appendFile", "fchmod", "fchown", "fdatasync", "fstat", "fsync", "ftruncate", "futimes", "glob", "open",
    "readFile", "writeFile",
  ]) {
    addFunction(bridge, name, callbackForm(sync[`${name}Sync`]));
  }
  const close = callbackForm(sync.closeSync);
  addFunction(bridge, "close", (fd, callback = rethrow) => close(fd, callback));
  addFunction(bridge.realpathSync, "native", (...args) => sync.realpathSync(...args));
  addFunction(bridge.realpath, "native", callbackForm(sync.realpathSync));

  // what util.promisify() makes of those with more than one result
  nameResults(bridge.read, ["bytesRead", "buffer"]);
  nameResults(bridge.readv, ["bytesRead", "buffers"]);
  nameResults(bridge.write, ["bytesWritten", "buffer"]);
  nameResults(bridge.writev, ["bytesWritten", "buffer"]);
  Object.defineProperty(bridge.exists, Symbol.for("nodejs.util.promisify.custom"), {
    value: (target: unknown) => new Promise((resolve) => bridge.exists(target, resolve)),
  });

  // for the main thread's fs proxy (helpers/napi-wasm-worker handleFsProxy):
  // answers it copies straight into the shared reply buffer
  Object.defineProperty(bridge, FS_PROXY_INTERNALS, {
    value: { readStoredBytes, files },
    enumerable: false,
  });
  nameClasses(bridge);
  return bridge;
}

export default buildFileSystemBridge;
