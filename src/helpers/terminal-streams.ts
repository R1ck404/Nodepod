// The streams of a terminal, and those of a process: process.stdout, stderr and stdin.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { DEFAULT_TERMINAL } from "../constants/config.js";
import { Buffer } from "../polyfills/buffer.js";
import { TcpSocket } from "../polyfills/net.js";
import { Duplex } from "../polyfills/stream.js";
import { StringDecoder } from "../polyfills/string_decoder.js";
import { nodeError } from "./argument-errors.js";
import { bytesToText } from "./byte-text.js";
import { getRegistry } from "./event-loop.js";
import { forcedColorDepth, getColorDepth, parseColorCount } from "./terminal-colors.js";
import { clearLine, clearScreenDown, cursorTo, moveCursor } from "./terminal-cursor.js";

type Done = (error?: Error | null) => void;
type Environment = Record<string, string | undefined>;

const ownStreams = (): any[] => {
  const process = (globalThis as any).process;
  return [process?.stdin, process?.stdout, process?.stderr];
};

export const isatty = (fd: unknown): boolean => (fd === 0 || fd === 1 || fd === 2) && !!ownStreams()[fd]?.isTTY;

function requireTerminal(fd: unknown): void {
  if (!Number.isInteger(fd) || (fd as number) < 0) {
    throw nodeError(RangeError, "ERR_INVALID_FD", `"fd" must be a positive integer: ${String(fd)}`);
  }
  if (isatty(fd)) return;
  const message = "TTY initialization failed: uv_tty_init returned EINVAL (invalid argument)";
  throw Object.assign(nodeError(Error, "ERR_TTY_INIT_FAILED", message), {
    name: "SystemError",
    errno: -22,
    syscall: "uv_tty_init",
  });
}

// Writing

export interface WriteStream extends TcpSocket {
  isTTY: boolean;
  columns: number;
  rows: number;
  fd?: number;
  getColorDepth(env?: Environment): number;
  hasColors(count?: number | Environment, env?: Environment): boolean;
  getWindowSize(): [columns: number, rows: number];
  clearLine(direction: -1 | 0 | 1, callback?: Done): boolean;
  clearScreenDown(callback?: Done): boolean;
  cursorTo(x: number, y?: number | Done | null, callback?: Done): boolean;
  moveCursor(dx: number, dy: number, callback?: Done): boolean;
  /** Writes text to where the stream goes. */
  _send(text: string): void;
  /** Sets both at once: one 'resize' event, or none when nothing changed. */
  _setSize?(columns: number, rows: number): boolean;
}

export interface WriteStreamConstructor {
  new (fd: number): WriteStream;
  (fd: number): WriteStream;
  prototype: any;
}

export const WriteStream = function WriteStream(this: any, fd: number) {
  if (!(this instanceof (WriteStream as any))) return new (WriteStream as any)(fd);
  requireTerminal(fd);
  const [, stdout, stderr] = ownStreams();
  const target = fd === 2 ? stderr : stdout;
  startOutput(this, (text) => target._send(text));
  this.columns = target.columns;
  this.rows = target.rows;
} as unknown as WriteStreamConstructor;

Object.setPrototypeOf(WriteStream.prototype, TcpSocket.prototype);
Object.setPrototypeOf(WriteStream, TcpSocket);

function startOutput(stream: any, send: (text: string) => void): void {
  Duplex.call(stream, { readable: false, decodeStrings: false });
  stream._send = send;
}

const RE_UTF8 = /^utf-?8$/i;

const writeMethods = {
  isTTY: true,

  _write(this: any, chunk: string | Uint8Array, encoding: BufferEncoding, callback: Done): void {
    let text: string;
    if (typeof chunk === "string" && RE_UTF8.test(encoding) && !this._decoder) {
      text = chunk;
    } else if (this._isStdio && !this.isTTY) {
      // (another program gets the same bytes)
      text = bytesToText(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    } else {
      // a character can be split over several writes
      this._decoder ??= new StringDecoder();
      text = this._decoder.write(typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk);
    }
    try {
      if (text) this._send(text);
    } finally {
      callback();
    }
  },

  _destroy(error: Error | null, callback: Done): void {
    callback(error);
  },

  getColorDepth(this: any, env: Environment = (globalThis as any).process?.env ?? {}): number {
    // (the streams of a process have these methods without a terminal too, unlike in Node)
    return this?.isTTY === false ? (forcedColorDepth(env) ?? 1) : getColorDepth(env);
  },

  hasColors(this: any, ...args: [count?: number | Environment, env?: Environment]): boolean {
    const [count, env] = parseColorCount(...args);
    return count <= 2 ** writeMethods.getColorDepth.call(this, env);
  },

  getWindowSize(this: any): [number, number] {
    return [this.columns, this.rows];
  },

  // (the size is always up to date)
  _refreshSize(): void {},

  cursorTo(this: any, x: number, y?: number | Done | null, callback?: Done): boolean {
    return cursorTo(this, x, y, callback);
  },
  moveCursor(this: any, dx: number, dy: number, callback?: Done): boolean {
    return moveCursor(this, dx, dy, callback);
  },
  clearLine(this: any, direction: number, callback?: Done): boolean {
    return clearLine(this, direction, callback);
  },
  clearScreenDown(this: any, callback?: Done): boolean {
    return clearScreenDown(this, callback);
  },
};
Object.assign(WriteStream.prototype, writeMethods);

/** process.stdout or process.stderr. They can't be closed: after end() one can write again. */
export function createOutputStream(fd: 1 | 2, send: (text: string) => void): WriteStream {
  const stream = Object.create(WriteStream.prototype);
  startOutput(stream, send);
  stream.fd = fd;
  stream.isTTY = false;
  stream._isStdio = true;
  stream.destroySoon = stream.destroy;
  stream._destroy = (error: Error | null, callback: Done) => {
    callback(error);
    stream._undestroy();
  };
  addSize(stream);
  return stream;
}

/** `columns` and `rows`, which emit 'resize' when they change. */
function addSize(stream: any): void {
  const size = { columns: DEFAULT_TERMINAL.COLUMNS as number, rows: DEFAULT_TERMINAL.ROWS as number };
  const set = (changes: Partial<typeof size>): boolean => {
    let changed = false;
    for (const name of ["columns", "rows"] as const) {
      const value = Number(changes[name] ?? NaN);
      if (!Number.isFinite(value) || value === size[name]) continue;
      size[name] = value;
      changed = true;
    }
    if (changed) stream.emit("resize");
    return changed;
  };
  for (const name of ["columns", "rows"] as const) {
    Object.defineProperty(stream, name, {
      get: () => size[name],
      set: (value: number) => void set({ [name]: value }),
      enumerable: true,
      configurable: true,
    });
  }
  Object.defineProperty(stream, "_setSize", {
    value: (columns: number, rows: number) => set({ columns, rows }),
    writable: true,
    configurable: true,
  });
}

// Reading

export interface ReadStream extends TcpSocket {
  isTTY: boolean;
  isRaw: boolean;
  fd?: number;
  setRawMode(flag: boolean): this;
  /** Input for a program that doesn't wait: undefined at the end, null when there is nothing yet. */
  _take?(size: number): Uint8Array | null | undefined;
  /** Calls back once, when there is more input or when it has ended. */
  _whenMore?(callback: () => void): void;
}

export interface ReadStreamConstructor {
  new (fd: number, options?: object): ReadStream;
  (fd: number, options?: object): ReadStream;
  prototype: any;
}

/** What a stream reads from: it only has to send input between start() and stop(). */
interface Input {
  start(): void;
  stop(): void;
}

// (from process.stdin: there is no other input)
export const ReadStream = function ReadStream(this: any, fd: number, options?: object) {
  if (!(this instanceof (ReadStream as any))) return new (ReadStream as any)(fd, options);
  requireTerminal(fd);
  const [stdin] = ownStreams();
  const onData = (chunk: Uint8Array) => this._feedData(chunk);
  const onEnd = () => this._feedEnd();
  startInput(this, options, {
    start() {
      stdin.on("data", onData);
      stdin.on("end", onEnd);
      stdin.resume();
    },
    stop() {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.pause();
    },
  });
  this.isTTY = true;
  this.setRawMode = (flag: boolean) => {
    stdin.setRawMode(flag);
    return ReadStream.prototype.setRawMode.call(this, flag);
  };
} as unknown as ReadStreamConstructor;

Object.setPrototypeOf(ReadStream.prototype, TcpSocket.prototype);
Object.setPrototypeOf(ReadStream, TcpSocket);

function startInput(stream: any, options: object | undefined, input: Input): void {
  Duplex.call(stream, { ...options, writable: false });
  stream.isRaw = false;
  let reading = false;
  let ended = false;
  let taking = false;
  let waiting: Array<() => void> = [];
  const wake = () => {
    const callbacks = waiting;
    waiting = [];
    for (const callback of callbacks) callback();
  };
  const stop = () => {
    if (reading) input.stop();
    reading = false;
  };
  stream._read = () => {
    if (reading || ended || taking) return;
    reading = true;
    input.start();
  };
  stream._destroy = (error: Error | null, callback: Done) => {
    ended = true;
    stop();
    callback(error);
  };
  stream._feedData = (chunk: Uint8Array | string) => {
    TcpSocket.prototype._feedData.call(stream, chunk);
    wake();
  };
  stream._feedEnd = () => {
    ended = true;
    stop();
    stream.push(null);
    wake();
  };
  stream._whenMore = (callback: () => void) => {
    // (the process doesn't exit while it waits)
    const handle = getRegistry().register("FSReqCallback");
    waiting.push(() => {
      handle.close();
      callback();
    });
  };
  stream._take = (size: number) => {
    const available = Math.min(size, stream.readableLength);
    if (available === 0) return ended ? undefined : null;
    taking = true;
    const chunk = stream.read(available);
    taking = false;
    if (!reading) stream._readableState.reading = false;
    return typeof chunk === "string" ? Buffer.from(chunk, stream.readableEncoding) : chunk;
  };
  // as in Node: it stops a little later, unless someone wants to go on by then
  stream.on("pause", () =>
    queueMicrotask(() => {
      if (!reading || stream.readableFlowing) return;
      stream._readableState.reading = false;
      stop();
    }),
  );
}

ReadStream.prototype.setRawMode = function setRawMode(flag: boolean): any {
  this.isRaw = !!flag;
  return this;
};

/** process.stdin, which gets its input from _feedData() and _feedEnd(). */
export function createInputStream(): ReadStream {
  const stream = Object.create(ReadStream.prototype);
  let refed = true;
  // the process doesn't exit while it reads
  startInput(stream, undefined, {
    start() {
      stream._elHandle = getRegistry().register("TTYWrap", { refed });
    },
    stop() {
      stream._elHandle?.close();
      stream._elHandle = null;
    },
  });
  for (const name of ["ref", "unref"] as const) {
    stream[name] = () => {
      refed = name === "ref";
      return ReadStream.prototype[name].call(stream);
    };
  }
  stream.fd = 0;
  stream.isTTY = false;
  return stream;
}
