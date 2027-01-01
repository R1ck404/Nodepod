// An open file with promises: what fs.promises.open() gives.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { asyncDisposeSymbol } from "./dispose-symbols.js";
import type { FileStat } from "../memory-volume.js";
import { Buffer } from "../polyfills/buffer.js";
import { EventEmitter } from "../polyfills/events.js";
import { Interface } from "../polyfills/readline.js";
import { nodeError, requireBoolean, requireInteger, requireObject } from "./argument-errors.js";
import { withName } from "./class-names.js";
import {
  isView,
  parseFileMode,
  parseFileTime,
  parseOwner,
  requireBuffers,
  somewhere,
  toBytes,
  toContent,
  toFileOptions,
  toRead,
  toReadWith,
  toWrite,
  type FileOptions,
  type TransferOptions,
  type View,
} from "./file-arguments.js";
import type { ReadStream, ReadStreamOptions, WriteStream, WriteStreamOptions } from "./file-streams.js";
import { promiseWork, type OpenFiles } from "./open-files.js";
import { BigIntStats } from "./stats.js";
import { abortError } from "./stream-checks.js";
import { settledPromise, settledResolve } from "./sync-scope.js";

const WEB_CHUNK = 16384;

/** What a handle works with: the files of its process, and the streams of its node:fs. */
export interface FileAccess {
  files: OpenFiles;
  ReadStream: new (path: undefined, options: ReadStreamOptions) => ReadStream;
  WriteStream: new (path: undefined, options: WriteStreamOptions) => WriteStream;
}

interface Closing {
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

/** A stream uses the file: until releaseFile() it isn't closed. */
export let holdFile: (handle: FileHandle) => void;
export let releaseFile: (handle: FileHandle) => void;

export function stopIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal.reason);
}

export const isIterable = (value: any): value is AsyncIterable<unknown> =>
  typeof value !== "string" && !isView(value) && value != null &&
  (typeof value[Symbol.asyncIterator] === "function" || typeof value[Symbol.iterator] === "function");

// (without the methods of an object, as in Node)
const result = <T extends object>(values: T): T => Object.assign(Object.create(null), values);

export class FileHandle extends (EventEmitter as unknown as { new (): EventEmitter }) {
  static {
    withName("FileHandle", this);
    holdFile = (handle) => void handle.#users++;
    releaseFile = (handle) => handle.#release();
  }

  #access: FileAccess;
  #fd: number;
  #users = 1;
  #closing: Closing | undefined;
  #hasWebStream = false;

  constructor(access: FileAccess, fd: number) {
    super();
    this.#access = access;
    this.#fd = fd;
  }

  /** -1 when it is closed. */
  get fd(): number {
    return this.#fd;
  }

  getAsyncId(): number {
    return this.#fd;
  }

  #requireOpen(syscall: string): void {
    if (this.#fd === -1) throw Object.assign(new Error("file closed"), { code: "EBADF", syscall });
  }

  #run<T>(syscall: string, work: (files: OpenFiles, fd: number) => T): Promise<T> {
    return promiseWork(() => {
      this.#requireOpen(syscall);
      return work(this.#access.files, this.#fd);
    });
  }

  read<T extends View>(buffer: T, offset?: number | null, length?: number | null, position?: number | bigint | null): Promise<{ bytesRead: number; buffer: T }>;
  read<T extends View>(buffer: T, options: TransferOptions): Promise<{ bytesRead: number; buffer: T }>;
  read(options?: TransferOptions | null): Promise<{ bytesRead: number; buffer: View }>;
  read(first?: unknown, second?: unknown, length?: unknown, position?: unknown): Promise<{ bytesRead: number; buffer: View }> {
    return this.#run("read", (files, fd) => {
      let transfer;
      if (!isView(first)) transfer = toReadWith(first);
      else if (second !== null && typeof second === "object") transfer = toReadWith(second, first);
      else {
        const rest = length ?? first.byteLength - ((second as number) ?? 0);
        transfer = { buffer: first as View, ...toRead(first, second, rest, position) };
      }
      const { buffer, bytes, position: at } = transfer;
      return result({ bytesRead: bytes.length && files.read(fd, bytes, at), buffer });
    });
  }

  readv<T extends View[]>(buffers: T, position?: number | null): Promise<{ bytesRead: number; buffers: T }> {
    return this.#run("readv", (files, fd) => {
      requireBuffers(buffers);
      return result({ bytesRead: files.readMany(fd, toBytes(buffers), somewhere(position)), buffers });
    });
  }

  /** What is left of it. */
  readFile(options?: FileOptions | string | null): Promise<any> {
    return this.#run("readFile", (files, fd) => {
      const { encoding, signal } = toFileOptions(options);
      stopIfAborted(signal);
      const bytes = files.readAll(fd);
      const buffer = Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.length);
      return encoding && encoding !== "buffer" ? buffer.toString(encoding as BufferEncoding) : buffer;
    });
  }

  write<T extends View>(buffer: T, offset?: number | null, length?: number | null, position?: number | null): Promise<{ bytesWritten: number; buffer: T }>;
  write<T extends View>(buffer: T, options?: TransferOptions): Promise<{ bytesWritten: number; buffer: T }>;
  write(text: string, position?: number | null, encoding?: BufferEncoding | null): Promise<{ bytesWritten: number; buffer: string }>;
  write(buffer: any, offset?: unknown, length?: unknown, position?: unknown): Promise<{ bytesWritten: number; buffer: any }> {
    return this.#run("write", (files, fd) => {
      if (buffer?.byteLength === 0) return result({ bytesWritten: 0, buffer });
      const { bytes, position: at } = toWrite(buffer, offset, length, position);
      return result({ bytesWritten: files.write(fd, bytes, at), buffer });
    });
  }

  writev<T extends View[]>(buffers: T, position?: number | null): Promise<{ bytesWritten: number; buffers: T }> {
    return this.#run("writev", (files, fd) => {
      requireBuffers(buffers);
      return result({ bytesWritten: files.writeMany(fd, toBytes(buffers), somewhere(position)), buffers });
    });
  }

  writeFile(data: unknown, options?: FileOptions | string | null): Promise<void> {
    if (isIterable(data)) return this.#writeEach(data, options);
    return this.#run("writeFile", (files, fd) => {
      const { encoding, signal, flush } = toFileOptions(options);
      if (flush != null) requireBoolean(flush, "options.flush");
      const bytes = toContent(data, encoding);
      stopIfAborted(signal);
      files.write(fd, bytes, null);
    });
  }

  async #writeEach(data: AsyncIterable<unknown>, options: unknown): Promise<void> {
    this.#requireOpen("writeFile");
    const { encoding, signal } = toFileOptions(options);
    holdFile(this);
    try {
      stopIfAborted(signal);
      for await (const piece of data) {
        stopIfAborted(signal);
        const bytes = isView(piece) ? toContent(piece) : Buffer.from(piece as string, (encoding || "utf8") as BufferEncoding);
        this.#access.files.write(this.#fd, bytes, null);
      }
    } finally {
      releaseFile(this);
    }
  }

  appendFile(data: unknown, options?: FileOptions | string | null): Promise<void> {
    return this.writeFile(data, options);
  }

  truncate(length = 0): Promise<void> {
    return this.#run("ftruncate", (files, fd) => {
      requireInteger(length, "len");
      files.truncate(fd, Math.max(0, length));
    });
  }

  stat(options?: { bigint?: boolean }): Promise<FileStat> {
    return this.#run("fstat", (files, fd) => {
      const stats = files.stat(fd);
      return options?.bigint ? (new BigIntStats(stats) as unknown as FileStat) : stats;
    });
  }

  sync(): Promise<void> {
    return this.#run("fsync", (files, fd) => files.sync(fd));
  }

  datasync(): Promise<void> {
    return this.#run("fdatasync", (files, fd) => files.sync(fd, "fdatasync"));
  }

  chmod(mode: number | string): Promise<void> {
    return this.#run("fchmod", (files, fd) => files.change(fd, { mode: parseFileMode(mode) }, "fchmod"));
  }

  chown(uid: number, gid: number): Promise<void> {
    return this.#run("fchown", (files, fd) => {
      files.change(fd, { uid: parseOwner(uid, "uid"), gid: parseOwner(gid, "gid") }, "fchown");
    });
  }

  utimes(atime: unknown, mtime: unknown): Promise<void> {
    return this.#run("futimes", (files, fd) => {
      const change = { atimeMs: parseFileTime(atime, "atime") * 1000, mtimeMs: parseFileTime(mtime, "mtime") * 1000 };
      files.change(fd, change, "futimes");
    });
  }

  createReadStream(options?: ReadStreamOptions): ReadStream {
    return new this.#access.ReadStream(undefined, { ...options, fd: this });
  }

  createWriteStream(options?: WriteStreamOptions): WriteStream {
    return new this.#access.WriteStream(undefined, { ...options, fd: this });
  }

  readLines(options?: ReadStreamOptions): Interface {
    return new Interface({ input: this.createReadStream(options), crlfDelay: Infinity });
  }

  readableWebStream(options: { type?: string; autoClose?: boolean } = {}): ReadableStream<Uint8Array> {
    const refusal = this.#fd === -1 ? "closed" : this.#closing ? "closing" : this.#hasWebStream ? "locked" : null;
    if (refusal) throw nodeError(Error, "ERR_INVALID_STATE", `Invalid state: The FileHandle is ${refusal}`);
    requireObject(options, "options");
    const { autoClose = false } = options;
    requireBoolean(autoClose, "options.autoClose");
    this.#hasWebStream = true;
    holdFile(this);

    let controller: ReadableStreamDefaultController<Uint8Array> | ReadableByteStreamController;
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      releaseFile(this);
      if (autoClose) await this.close();
    };
    const end = () => {
      controller.close();
      // (a reader with a buffer of its own is still waiting)
      (controller as ReadableByteStreamController).byobRequest?.respond(0);
    };
    const source = {
      start(given: typeof controller) {
        controller = given;
      },
      pull: async () => {
        const { bytesRead, buffer } = await this.read(new Uint8Array(WEB_CHUNK));
        if (bytesRead > 0) {
          controller.enqueue(buffer.subarray(0, bytesRead) as Uint8Array<ArrayBuffer>);
          return;
        }
        end();
        await finish();
      },
      cancel: finish,
    };
    this.once("close", () => {
      if (done) return;
      end();
      void finish();
    });
    try {
      return new ReadableStream({ ...source, type: "bytes" } as UnderlyingByteSource);
    } catch {
      // not every browser has streams of bytes
      return new ReadableStream(source as UnderlyingDefaultSource<Uint8Array>);
    }
  }

  // (a property: it can be passed on without the handle)
  close = (): Promise<void> => {
    if (this.#fd === -1) return settledResolve();
    if (this.#closing) return this.#closing.promise;
    const closing = {} as Closing;
    closing.promise = settledPromise<void>((resolve, reject) => Object.assign(closing, { resolve, reject }));
    this.#closing = closing;
    this.#release();
    this.emit("close");
    return closing.promise;
  };

  #release(): void {
    if (--this.#users > 0) return;
    const fd = this.#fd;
    this.#fd = -1;
    const closing = this.#closing;
    this.#closing = undefined;
    try {
      this.#access.files.close(fd);
      closing?.resolve();
    } catch (error) {
      closing?.reject(error);
    }
  }

  async [asyncDisposeSymbol](): Promise<void> {
    await this.close();
  }
}
