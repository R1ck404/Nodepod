// The streams that read and write files: fs.ReadStream and fs.WriteStream.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { Buffer } from "../polyfills/buffer.js";
import { Readable, Writable, finished } from "../polyfills/stream.js";
import {
  invalidArgType,
  nodeError,
  outOfRange,
  requireBoolean,
  requireFunction,
  requireInteger,
} from "./argument-errors.js";
import { requireDescriptor, toFileOptions, type View } from "./file-arguments.js";
import { FileHandle, holdFile, releaseFile } from "./file-handle.js";

type Done = (error?: Error | null) => void;
type Transferred<T> = (error: Error | null, count: number, data: T) => void;

/** What a file stream uses: node:fs, or what the program gives for it. */
export interface FileOperations {
  open(path: unknown, flags: unknown, mode: unknown, done: (error: Error | null, fd?: number) => void): void;
  close(fd: number, done: Done): void;
  fsync(fd: number, done: Done): void;
  read(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | undefined, done: Transferred<Uint8Array>): void;
  write(fd: number, data: Uint8Array, offset: number, length: number, position: number | undefined, done: Transferred<Uint8Array>): void;
  writev(fd: number, data: Uint8Array[], position: number | undefined, done: Transferred<Uint8Array[]>): void;
}

interface FileStreamOptions {
  encoding?: BufferEncoding | null;
  flags?: string | number;
  mode?: number;
  fd?: number | FileHandle | null;
  autoClose?: boolean;
  emitClose?: boolean;
  start?: number;
  highWaterMark?: number;
  signal?: AbortSignal;
  fs?: Partial<FileOperations>;
}

export interface ReadStreamOptions extends FileStreamOptions {
  end?: number;
}

export interface WriteStreamOptions extends FileStreamOptions {
  flush?: boolean;
}

interface FileStream {
  path?: string | Uint8Array;
  fd: number | null;
  flags?: string | number;
  mode?: number;
  autoClose: boolean;
  /** not opened yet, or closed again */
  readonly pending: boolean;
  close(callback?: Done): void;
}

export interface ReadStream extends Readable, FileStream {
  bytesRead: number;
  start?: number;
  end: number;
  pos?: number;
}

export interface WriteStream extends Writable, FileStream {
  bytesWritten: number;
  start?: number;
  pos?: number;
  flush: boolean;
}

interface FileStreamConstructor<Stream, Options> {
  new (path?: unknown, options?: Options | string): Stream;
  (path?: unknown, options?: Options | string): Stream;
  prototype: any;
}

// (Node shows these in the output of util.inspect() too)
const kFs = Symbol("kFs");
const kIsPerformingIO = Symbol("kIsPerformingIO");
const kIoDone = Symbol("kIoDone");
const kHandle = Symbol("kHandle");

const notMade = (method: string): Error => nodeError(Error, "ERR_METHOD_NOT_IMPLEMENTED", `The ${method} method is not implemented`);

// open() does nothing, unless someone has put something in its place (as graceful-fs does)
function open(): void {}

function construct(this: any, callback: Done): void {
  if (typeof this.fd === "number") {
    callback();
    return;
  }
  if (this.open !== open) {
    // what it emits tells how it went
    const { emit } = this;
    this.emit = (...args: any[]) => {
      if (args[0] === "open" || args[0] === "error") {
        this.emit = emit;
        callback(args[0] === "error" ? args[1] : null);
        if (args[0] === "error") return true;
      }
      return emit.apply(this, args);
    };
    this.open();
    return;
  }
  this[kFs].open(this.path, this.flags, this.mode, (error: Error | null, fd: number) => {
    if (error) {
      callback(error);
      return;
    }
    this.fd = fd;
    callback();
    this.emit("open", fd);
    this.emit("ready");
  });
}

function destroy(this: any, error: Error | null, callback: Done): void {
  // never closed under a read or write that isn't done yet
  if (this[kIsPerformingIO]) this.once(kIoDone, (later: Error | null) => close(this, error || later, callback));
  else close(this, error, callback);
}

function close(stream: any, error: Error | null, callback: Done): void {
  const { fd } = stream;
  if (!fd) {
    callback(error);
    return;
  }
  const closeNow = (fault: Error | null) => {
    stream[kFs].close(fd, (problem?: Error | null) => callback(problem || fault));
    stream.fd = null;
  };
  if (stream.flush) stream[kFs].fsync(fd, (problem?: Error | null) => closeNow(error || problem || null));
  else closeNow(error);
}

/** The operations of node:fs on a FileHandle. */
function operationsOf(handle: FileHandle): Partial<FileOperations> {
  const settle = <T>(promise: Promise<T>, done: (value: T) => void, fail: (error: Error) => void) =>
    void promise.then(done, fail);
  return {
    close(_fd, done) {
      releaseFile(handle);
      settle(handle.close(), () => done(), done);
    },
    fsync: (_fd, done) => settle(handle.sync(), () => done(), done),
    read: (_fd, buffer, offset, length, position, done) =>
      settle(handle.read(buffer, offset, length, position), (r) => done(null, r.bytesRead, buffer), (e) => done(e, 0, buffer)),
    write: (_fd, data, offset, length, position, done) =>
      settle(handle.write(data, offset, length, position), (r) => done(null, r.bytesWritten, data), (e) => done(e, 0, data)),
    writev: (_fd, data, position, done) =>
      settle(handle.writev(data, position), (r) => done(null, r.bytesWritten, data), (e) => done(e, 0, data)),
  };
}

const shared = {
  _construct: construct,
  _destroy: destroy,
  open,
};

function addSharedParts(prototype: any, state: "_readableState" | "_writableState"): void {
  Object.assign(prototype, shared);
  Object.defineProperties(prototype, {
    autoClose: {
      get(this: any) {
        return this[state].autoDestroy;
      },
      set(this: any, value: boolean) {
        this[state].autoDestroy = value;
      },
      configurable: true,
    },
    pending: {
      get(this: any) {
        return this.fd === null;
      },
      configurable: true,
    },
  });
}

/** ReadStream and WriteStream, on the files of `fs`. `toPath` checks a path and makes it a string. */
export function createFileStreams(
  fs: FileOperations,
  toPath: (path: unknown) => string | Uint8Array,
): {
  ReadStream: FileStreamConstructor<ReadStream, ReadStreamOptions>;
  WriteStream: FileStreamConstructor<WriteStream, WriteStreamOptions>;
} {
  /** What both kinds have: the file (or where it is), and where in it to begin. */
  function setUp(stream: any, path: unknown, given: unknown, defaultFlags: string): any {
    const options: FileStreamOptions = {};
    // (the inherited ones too)
    for (const name in toFileOptions(given)) (options as any)[name] = (given as any)[name];
    if (typeof given === "string") options.encoding = given as BufferEncoding;
    if (options.fd == null) {
      stream.fd = null;
      stream[kFs] = options.fs || fs;
      requireFunction(stream[kFs].open, "options.fs.open");
      stream.path = toPath(path);
      stream.flags = options.flags === undefined ? defaultFlags : options.flags;
      stream.mode = options.mode === undefined ? 0o666 : options.mode;
    } else {
      stream.fd = takeFile(stream, options);
      requireDescriptor(stream.fd);
    }
    (options as any).autoDestroy = options.autoClose === undefined ? true : options.autoClose;
    return options;
  }

  function takeFile(stream: any, { fd, fs: given }: FileStreamOptions): number {
    if (typeof fd === "number") {
      stream[kFs] = given || fs;
      return fd;
    }
    if (!(fd instanceof FileHandle)) throw invalidArgType("options.fd", "of type number or an instance of FileHandle", fd);
    if (given) throw notMade("FileHandle with fs");
    stream[kHandle] = fd;
    stream[kFs] = operationsOf(fd);
    holdFile(fd);
    fd.on("close", stream.close.bind(stream));
    return fd.fd;
  }

  function startAt(stream: any, start: number | undefined): void {
    stream.start = start;
    stream.pos = undefined;
    stream[kIsPerformingIO] = false;
    if (start === undefined) return;
    requireInteger(start, "start", 0);
    stream.pos = start;
  }

  // (functions and not classes: packages such as graceful-fs call them with their own `this`)
  function ReadStream(this: any, path?: unknown, options?: ReadStreamOptions | string): any {
    if (!(this instanceof (ReadStream as any))) return new (ReadStream as any)(path, options);
    const given = setUp(this, path, options, "r");
    given.highWaterMark ??= 64 * 1024;
    requireFunction(this[kFs].read, "options.fs.read");
    if (given.autoDestroy) requireFunction(this[kFs].close, "options.fs.close");

    startAt(this, given.start);
    this.bytesRead = 0;
    this.end = given.end === undefined ? Infinity : given.end;
    if (this.end !== Infinity) {
      requireInteger(this.end, "end", 0);
      if (this.start !== undefined && this.start > this.end) {
        throw outOfRange("start", `<= "end" (here: ${this.end})`, this.start);
      }
    }
    Readable.call(this, given);
  }
  Object.setPrototypeOf(ReadStream.prototype, Readable.prototype);
  Object.setPrototypeOf(ReadStream, Readable);
  addSharedParts(ReadStream.prototype, "_readableState");

  ReadStream.prototype._read = function (this: any, size: number) {
    const done = this.pos !== undefined ? this.pos : this.bytesRead;
    const length = Math.min(this.end - done + 1, size);
    if (length <= 0) {
      this.push(null);
      return;
    }
    this[kIsPerformingIO] = true;
    this[kFs].read(this.fd, Buffer.allocUnsafeSlow(length), 0, length, this.pos, (error: Error | null, count: number, buffer: Buffer) => {
      this[kIsPerformingIO] = false;
      if (this.destroyed) {
        this.emit(kIoDone, error);
        return;
      }
      if (error) {
        this.destroy(error);
        return;
      }
      if (count <= 0) {
        this.push(null);
        return;
      }
      if (this.pos !== undefined) this.pos += count;
      this.bytesRead += count;
      // (a small piece doesn't keep the memory of a big one)
      this.push(count === buffer.length ? buffer : Buffer.from(buffer.subarray(0, count)));
    });
  };

  ReadStream.prototype.close = function (this: any, callback?: Done) {
    if (typeof callback === "function") finished(this, callback);
    this.destroy();
  };

  function WriteStream(this: any, path?: unknown, options?: WriteStreamOptions | string): any {
    if (!(this instanceof (WriteStream as any))) return new (WriteStream as any)(path, options);
    const given = setUp(this, path, options, "w");
    given.decodeStrings = true;
    const operations = this[kFs];
    if (!operations.write && !operations.writev) {
      throw invalidArgType("options.fs.write", "of type function", operations.write);
    }
    if (operations.write) requireFunction(operations.write, "options.fs.write");
    if (operations.writev) requireFunction(operations.writev, "options.fs.writev");
    if (given.autoDestroy) requireFunction(operations.close, "options.fs.close");

    this.flush = given.flush ?? false;
    if (given.flush != null) {
      requireBoolean(given.flush, "options.flush");
      requireFunction(operations.fsync, "options.fs.fsync");
    }
    if (!operations.write) this._write = null;
    if (!operations.writev) this._writev = null;

    startAt(this, given.start);
    this.bytesWritten = 0;
    Writable.call(this, given);
    if (given.encoding) this.setDefaultEncoding(given.encoding);
  }
  Object.setPrototypeOf(WriteStream.prototype, Writable.prototype);
  Object.setPrototypeOf(WriteStream, Writable);
  addSharedParts(WriteStream.prototype, "_writableState");

  /** Writes all of it, in as many goes as that takes. */
  function writeAll(stream: any, pieces: Uint8Array[], callback: Done): void {
    const size = pieces.reduce((sum, { length }) => sum + length, 0);
    const from: number | undefined = stream.pos;
    if (from !== undefined) stream.pos += size;
    stream[kIsPerformingIO] = true;

    const finish = (error?: Error | null) => {
      stream[kIsPerformingIO] = false;
      callback(error);
      // (now the file can be closed)
      if (stream.destroyed) stream.emit(kIoDone, error);
    };
    const writeRest = (rest: Uint8Array[], written: number, failures: number) => {
      const next: Transferred<unknown> = (error, count) => {
        if ((error as { code?: string } | null)?.code === "EAGAIN") {
          error = null;
          count = 0;
        }
        if (stream.destroyed || error) {
          finish(error || nodeError(Error, "ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed"));
          return;
        }
        stream.bytesWritten += count;
        written += count;
        if (written >= size) finish();
        else if (count === 0 && failures >= 5) finish(nodeError(Error, "ERR_SYSTEM_ERROR", "write failed"));
        else writeRest([Buffer.concat(rest).subarray(count)], written, count ? 0 : failures + 1);
      };
      const position = from === undefined ? undefined : from + written;
      if (rest.length === 1 && stream[kFs].write) stream[kFs].write(stream.fd, rest[0], 0, rest[0].length, position, next);
      else stream[kFs].writev(stream.fd, rest, position, next);
    };
    writeRest(pieces, 0, 0);
  }

  WriteStream.prototype._write = function (this: any, data: Uint8Array, _encoding: string, callback: Done) {
    writeAll(this, [data], callback);
  };

  WriteStream.prototype._writev = function (this: any, chunks: Array<{ chunk: Uint8Array }>, callback: Done) {
    writeAll(this, chunks.map(({ chunk }) => chunk), callback);
  };

  WriteStream.prototype.close = function (this: any, callback?: Done) {
    if (callback) {
      if (this.closed) {
        queueMicrotask(callback);
        return;
      }
      this.on("close", callback);
    }
    if (!this.autoClose) {
      // (Node leaves a stream open that was finished before)
      if (this.writableFinished) this.destroy();
      else this.on("finish", this.destroy);
    }
    // (and not destroy(): what was written so far has to get there)
    this.end();
  };

  WriteStream.prototype.destroySoon = WriteStream.prototype.end;

  return { ReadStream, WriteStream } as any;
}


