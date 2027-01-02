// The files a program has open, by descriptor. 0, 1 and 2 are the streams of the process.

import { FS_CONSTANTS } from "../constants/system.js";
import type { FileStat, MemoryVolume, MetaChange, VolumeFileHandle } from "../memory-volume.js";
import { Stats } from "./stats.js";
import type { ReadStream } from "./terminal-streams.js";
import { settledPromise } from "./sync-scope.js";
import { makeSystemError } from "./system-error.js";

const { O_APPEND, O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_RDWR, O_TRUNC, O_WRONLY } = FS_CONSTANTS;
const FIRST_FREE = 3;
const READ_AT_ONCE = 8192;
// what new files aren't allowed to have
const UMASK = 0o022;

const badDescriptor = (syscall: string): Error => makeSystemError("EBADF", syscall);

// EAGAIN error -> what calls back when it is worth trying again
const waits = new WeakMap<object, (retry: () => void) => void>();

/** Calls `retry` later if all that went wrong is that there was no input yet. Else it gives false. */
export function retryLater(error: unknown, retry: () => void): boolean {
  const wait = waits.get(error as object);
  wait?.(retry);
  return wait !== undefined;
}

/** A promise for work with files. It is done right away, unless it has to wait for input. */
export function promiseWork<T>(work: () => T): Promise<T> {
  return settledPromise((resolve, reject) => {
    const attempt = () => {
      try {
        resolve(work());
      } catch (error) {
        if (!retryLater(error, attempt)) reject(error);
      }
    };
    attempt();
  });
}

/** What can be open. Everything here is refused: each kind has what it can do. */
abstract class OpenFile {
  abstract stat(): FileStat;
  /** How many bytes it read into `target`. */
  read(_target: Uint8Array, _position: number | null): number {
    throw badDescriptor("read");
  }
  /** What is left of it. */
  readAll(): Uint8Array {
    const pieces: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const piece = new Uint8Array(Math.max(READ_AT_ONCE, this.stat().size - length));
      const count = this.read(piece, null);
      if (count === 0) break;
      pieces.push(piece.subarray(0, count));
      length += count;
    }
    if (pieces.length === 1) return pieces[0];
    const all = new Uint8Array(length);
    let at = 0;
    for (const piece of pieces) {
      all.set(piece, at);
      at += piece.length;
    }
    return all;
  }
  write(_data: Uint8Array, _position: number | null): number {
    throw badDescriptor("write");
  }
  truncate(_length: number): void {
    throw makeSystemError("EINVAL", "ftruncate");
  }
  sync(_syscall: string): void {}
  change(_change: MetaChange): void {}
  close(): void {}
}

class RegularFile extends OpenFile {
  #file: VolumeFileHandle;
  #flags: number;
  #position = 0;

  constructor(file: VolumeFileHandle, flags: number, readonly path: string) {
    super();
    this.#file = file;
    this.#flags = flags;
  }

  get #writable(): boolean {
    return (this.#flags & (O_WRONLY | O_RDWR)) !== 0;
  }

  stat(): FileStat {
    return this.#file.stat();
  }

  read(target: Uint8Array, position: number | null): number {
    if (this.#flags & O_WRONLY) throw badDescriptor("read");
    const count = this.#file.readInto(target, position ?? this.#position);
    if (position === null) this.#position += count;
    return count;
  }

  write(data: Uint8Array, position: number | null): number {
    if (!this.#writable) throw badDescriptor("write");
    if (data.length === 0) return 0;
    const at = this.#flags & O_APPEND ? this.#file.length : (position ?? this.#position);
    try {
      this.#file.writeAt(data, at);
    } catch (error) {
      // (the browser has no memory for it)
      throw error instanceof RangeError ? makeSystemError("ENOSPC", "write") : error;
    }
    if (position === null) this.#position = at + data.length;
    return data.length;
  }

  truncate(length: number): void {
    if (!this.#writable) super.truncate(length);
    try {
      this.#file.truncate(length);
    } catch (error) {
      throw error instanceof RangeError ? makeSystemError("EFBIG", "ftruncate") : error;
    }
  }

  sync(): void {
    this.#file.settle();
  }

  change(change: MetaChange): void {
    this.#file.change(change);
  }

  close(): void {
    this.#file.close();
  }
}

class Directory extends OpenFile {
  constructor(
    private volume: MemoryVolume,
    private path: string,
  ) {
    super();
  }

  stat(): FileStat {
    return this.volume.statSync(this.path);
  }

  read(): number {
    throw makeSystemError("EISDIR", "read");
  }

  change({ mode, uid, gid, atimeMs, mtimeMs }: MetaChange): void {
    if (mode !== undefined) this.volume.chmodSync(this.path, mode);
    if (uid !== undefined || gid !== undefined) {
      const now = this.stat();
      this.volume.chownSync(this.path, uid ?? now.uid, gid ?? now.gid);
    }
    if (atimeMs !== undefined) this.volume.utimesSync(this.path, atimeMs / 1000, mtimeMs! / 1000);
  }
}

// What isn't a file of the volume

const startedAt = Date.now();

function statDevice(mode: number, device: number): FileStat {
  return new Stats(0, mode, 1, 0, 0, device, 4096, device + 1, 0, 0, startedAt, startedAt, startedAt, startedAt);
}

const CHARACTER_DEVICE = 0o020000;

type Fill = (target: Uint8Array) => number;

/** /dev/null and the like: takes everything, and gives what `fill` makes. */
class Device extends OpenFile {
  constructor(private fill: Fill) {
    super();
  }

  stat(): FileStat {
    return statDevice(CHARACTER_DEVICE | 0o666, 0);
  }

  read(target: Uint8Array): number {
    return this.fill(target);
  }

  write(data: Uint8Array): number {
    return data.length;
  }
}

const RANDOM_AT_ONCE = 65536;

function fillRandom(target: Uint8Array): number {
  for (let at = 0; at < target.length; at += RANDOM_AT_ONCE) {
    const piece = target.subarray(at, at + RANDOM_AT_ONCE);
    piece.set(crypto.getRandomValues(new Uint8Array(piece.length)));
  }
  return target.length;
}

const fillZero: Fill = (target) => target.fill(0).length;

const DEVICES: Record<string, Fill> = {
  "/dev/null": () => 0,
  "/dev/zero": fillZero,
  "/dev/random": fillRandom,
  "/dev/urandom": fillRandom,
};

/** One of the streams of the process, read and written without waiting. */
class StandardStream extends OpenFile {
  constructor(private fd: number) {
    super();
  }

  get #stream(): any {
    const { process } = globalThis as any;
    return [process?.stdin, process?.stdout, process?.stderr][this.fd];
  }

  stat(): FileStat {
    return statDevice(CHARACTER_DEVICE | 0o620, this.fd);
  }

  /** Nothing at the end of the input. */
  #take(size: number): Uint8Array | undefined {
    if (this.fd !== 0) throw badDescriptor("read");
    const input = this.#stream as ReadStream | undefined;
    const taken = input?._take?.(size);
    if (taken !== null) return taken;
    // there may be more to come, but a browser can't stand still for it
    const error = makeSystemError("EAGAIN", "read");
    waits.set(error, (retry) => input!._whenMore!(retry));
    throw error;
  }

  read(target: Uint8Array): number {
    const input = this.#take(target.length);
    if (!input) return 0;
    target.set(input);
    return input.length;
  }

  readAll(): Uint8Array {
    // (all of it or nothing)
    this.#take(0);
    return super.readAll();
  }

  write(data: Uint8Array): number {
    if (this.fd === 0) throw badDescriptor("write");
    this.#stream?._write(data, "buffer", () => {});
    return data.length;
  }

  sync(syscall: string): void {
    throw makeSystemError("EINVAL", syscall);
  }
}

const STANDARD_STREAMS: Record<string, number> = {
  "/dev/stdin": 0,
  "/dev/stdout": 1,
  "/dev/stderr": 2,
  "/dev/fd/0": 0,
  "/dev/fd/1": 1,
  "/dev/fd/2": 2,
};

/** Whether the path is something other than a file of the volume. */
export const isDevice = (path: string): boolean =>
  path.startsWith("/dev/") && (Object.hasOwn(DEVICES, path) || Object.hasOwn(STANDARD_STREAMS, path));

/** The open files of one process. */
export class OpenFiles {
  #volume: MemoryVolume;
  #files = new Map<number, OpenFile>([0, 1, 2].map((fd) => [fd, new StandardStream(fd)]));
  #next = FIRST_FREE;

  constructor(volume: MemoryVolume) {
    this.#volume = volume;
  }

  /** `flags` as in fs.constants. */
  open(path: string, flags: number, mode: number): number {
    const file = this.#open(path, flags, mode);
    const fd = this.#next++;
    this.#files.set(fd, file);
    return fd;
  }

  #open(path: string, flags: number, mode: number): OpenFile {
    if (isDevice(path)) {
      return path in DEVICES ? new Device(DEVICES[path]) : new StandardStream(STANDARD_STREAMS[path]);
    }
    const volume = this.#volume;
    const mayCreate = (flags & O_CREAT) !== 0;
    const mustCreate = mayCreate && (flags & O_EXCL) !== 0;
    const mayWrite = (flags & (O_WRONLY | O_RDWR)) !== 0;
    const kind = volume.kindSync(path);

    if (mustCreate && (kind !== null || isLink(volume, path))) throw makeSystemError("EEXIST", "open", path);
    if (flags & O_NOFOLLOW && isLink(volume, path)) throw makeSystemError("ELOOP", "open", path);
    if (kind === "directory") {
      if (mayWrite || mayCreate) throw makeSystemError("EISDIR", "open", path);
      return new Directory(volume, path);
    }
    if (kind === "file" && flags & O_DIRECTORY) throw makeSystemError("ENOTDIR", "open", path);
    if (kind === null && !mayCreate) throw makeSystemError("ENOENT", "open", path);
    if (kind === null) makeParent(volume, path);

    const handle = volume.openFileHandleSync(path, {
      createMode: mayCreate ? mode & ~UMASK : undefined,
      truncate: mayWrite && (flags & O_TRUNC) !== 0,
    });
    return new RegularFile(handle, flags, path);
  }

  /** Where the file is that is open here, if it is one. */
  pathOf(fd: number): string | undefined {
    const file = this.#files.get(fd);
    return file instanceof RegularFile ? file.path : undefined;
  }

  #get(fd: number, syscall: string): OpenFile {
    const file = this.#files.get(fd);
    if (!file) throw badDescriptor(syscall);
    return file;
  }

  close(fd: number): void {
    this.#get(fd, "close").close();
    if (fd >= FIRST_FREE) this.#files.delete(fd);
  }

  /** How many bytes it read into `target`: from `position`, or else from where it was. */
  read(fd: number, target: Uint8Array, position: number | null): number {
    return this.#get(fd, "read").read(target, position);
  }

  write(fd: number, data: Uint8Array, position: number | null): number {
    return this.#get(fd, "write").write(data, position);
  }

  /** Fills the targets one after the other. */
  readMany(fd: number, targets: Uint8Array[], position: number | null): number {
    let total = 0;
    for (const target of targets) {
      const count = this.read(fd, target, position === null ? null : position + total);
      total += count;
      if (count < target.length) break;
    }
    return total;
  }

  writeMany(fd: number, pieces: Uint8Array[], position: number | null): number {
    let total = 0;
    for (const piece of pieces) total += this.write(fd, piece, position === null ? null : position + total);
    return total;
  }

  /** What is left of the file. */
  readAll(fd: number): Uint8Array {
    return this.#get(fd, "read").readAll();
  }

  stat(fd: number): FileStat {
    return this.#get(fd, "fstat").stat();
  }

  truncate(fd: number, length: number): void {
    this.#get(fd, "ftruncate").truncate(length);
  }

  sync(fd: number, syscall = "fsync"): void {
    this.#get(fd, syscall).sync(syscall);
  }

  change(fd: number, change: MetaChange, syscall: string): void {
    this.#get(fd, syscall).change(change);
  }
}

function isLink(volume: MemoryVolume, path: string): boolean {
  try {
    return volume.lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** (Node doesn't make it, but there are programs here that count on it.) */
export function makeParent(volume: MemoryVolume, path: string): void {
  const parent = path.slice(0, path.lastIndexOf("/")) || "/";
  const kind = volume.kindSync(parent);
  if (kind === "file") throw makeSystemError("ENOTDIR", "open", path);
  if (kind === null) volume.mkdirSync(parent, { recursive: true });
}
