// Stream polyfill -- Readable, Writable, Duplex, Transform, PassThrough, pipeline, finished.
// Uses function constructors (not classes) so Readable.call(this) works for pre-ES6 inheritance.

import { EventEmitter } from "./events.js";
import { Buffer } from "./buffer.js";
import { withName } from "../helpers/class-names.js";

function bufferByteLength(chunk: unknown): number {
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  if (typeof chunk === "string") return Buffer.byteLength(chunk);
  return 0;
}

// setEncoding("utf8") on a byte stream: decode across chunk boundaries (a
// character split between two chunks came out as two U+FFFD), without
// copying each chunk into a Buffer first
function decodeChunk(stream: any, item: Uint8Array): string | null {
  const enc = stream._encoding;
  if (enc !== "utf8" && enc !== "utf-8") return Buffer.from(item).toString(enc);
  const decoder: TextDecoder = (stream._utf8Decoder ??= new TextDecoder("utf-8"));
  const bytes = typeof SharedArrayBuffer !== "undefined" && item.buffer instanceof SharedArrayBuffer
    ? new Uint8Array(item)
    : item;
  const text = decoder.decode(bytes, STREAM_DECODE);
  return text === "" && bytes.length > 0 ? null : text;
}
const STREAM_DECODE = { stream: true } as const;

// the end of a decoded stream: whatever a trailing partial character decodes
// to goes out before 'end'
function flushEncodedTail(stream: any): void {
  const decoder: TextDecoder | undefined = stream._utf8Decoder;
  if (!decoder) return;
  stream._utf8Decoder = undefined;
  const rest = decoder.decode();
  if (rest) stream.emit("data", rest);
}

function endReadable(stream: any): void {
  if (!stream._terminated || stream._queue.length || stream._endFired) return;
  stream._endFired = true;
  queueMicrotask(() => {
    if (stream._queue.length) { stream._endFired = false; return; }
    if (stream.destroyed || stream._endEmitted) return;
    stream.readableEnded = true;
    stream.readable = false;
    stream._endEmitted = true;
    flushEncodedTail(stream);
    stream.emit("end");
    if (stream._autoDestroy && !(stream.writable && !stream.writableFinished)) stream.destroy();
  });
}

function notifyReadable(stream: any): void {
  if (stream._readableNotificationScheduled || !stream.listenerCount("readable")) return;
  stream._readableNotificationScheduled = true;
  queueMicrotask(() => {
    stream._readableNotificationScheduled = false;
    if (!stream.destroyed && !stream._endEmitted && (stream._queue.length || stream._terminated)) {
      stream.emit("readable");
    }
  });
}

function listenReadable(stream: any): void {
  stream.pause();
  notifyReadable(stream);
  // Lazy producers must be started even when no data listener enables flow.
  queueMicrotask(() => {
    if (!stream.destroyed && !stream._terminated && !stream._reading) stream.read(0);
  });
}

// Readable

export interface Readable extends EventEmitter {
  readable: boolean;
  readableEnded: boolean;
  readableFlowing: boolean | null;
  destroyed: boolean;
  closed: boolean;
  errored: Error | null;
  readableObjectMode: boolean;
  readableHighWaterMark: number;
  readableDidRead: boolean;
  readableAborted: boolean;
  _readableState: any;
  _read(size: number): void;
  _destroy(err: Error | null, cb: (err?: Error | null) => void): void;
  readonly readableLength: number;
  readonly readableEncoding: BufferEncoding | null;
  _rawBind(evt: string | symbol, fn: (...args: unknown[]) => void): this;
  on(evt: string | symbol, fn: (...args: any[]) => void): this;
  addListener(evt: string | symbol, fn: (...args: any[]) => void): this;
  once(evt: string | symbol, fn: (...args: any[]) => void): this;
  push(chunk: any): boolean;
  unshift(chunk: any): void;
  read(amount?: number): any;
  resume(): this;
  pause(): this;
  isPaused(): boolean;
  pipe(target: any, options?: { end?: boolean }): any;
  unpipe(target?: any): this;
  setEncoding(enc: string): this;
  close(cb?: (err?: Error | null) => void): void;
  destroy(fault?: Error): this;
  wrap(oldStream: EventEmitter): this;
  [Symbol.asyncIterator](): AsyncIterableIterator<unknown>;
}

interface ReadableConstructor {
  new (opts?: any): Readable;
  (this: any, opts?: any): void;
  prototype: any;
  toWeb(readable: Readable): ReadableStream<Uint8Array>;
  fromWeb(webStream: ReadableStream, opts?: any): Readable;
  from(source: Iterable<unknown> | AsyncIterable<unknown>, opts?: any): Readable;
}

export const Readable = function Readable(this: any, opts?: any) {
  if (!this) return;
  EventEmitter.call(this);

  this._queue = [];
  this._terminated = false;
  this._active = false;
  this._endFired = false;
  this._endEmitted = false;
  this._objectMode = false;
  this._reading = false;
  this._highWaterMark = 16384;
  this._autoDestroy = true;
  this._encoding = null;
  this._readableByteLength = 0;
  this._draining = false;

  this.readable = true;
  this.readableEnded = false;
  this.readableFlowing = null;
  this.destroyed = false;
  this.closed = false;
  this.errored = null;
  this.readableObjectMode = false;
  this.readableHighWaterMark = 16384;
  this.readableDidRead = false;
  this.readableAborted = false;

  // _readableState proxy so libs like readable-stream can inspect internals
  const self = this;
  this._readableState = {
    get objectMode() { return self._objectMode; },
    get highWaterMark() { return self._highWaterMark; },
    get ended() { return self._terminated; },
    get endEmitted() { return self._endEmitted; },
    set endEmitted(v: boolean) { self._endEmitted = v; },
    get flowing() { return self.readableFlowing; },
    set flowing(v: boolean | null) { self.readableFlowing = v; },
    get reading() { return self._reading; },
    get length() { return self.readableLength; },
    get destroyed() { return self.destroyed; },
    get errored() { return self.errored; },
    get closed() { return self.closed; },
    pipes: [],
    awaitDrainWriters: null,
    multiAwaitDrain: false,
    readableListening: false,
    resumeScheduled: false,
    paused: true,
    emitClose: true,
    get autoDestroy() { return self._autoDestroy; },
    defaultEncoding: "utf8",
    needReadable: false,
    emittedReadable: false,
    readingMore: false,
    dataEmitted: false,
  };

  if (opts) {
    if (opts.objectMode) {
      this._objectMode = true;
      this.readableObjectMode = true;
      if (opts.highWaterMark === undefined) {
        this._highWaterMark = 16;
        this.readableHighWaterMark = 16;
      }
    }
    if (opts.highWaterMark !== undefined) {
      this._highWaterMark = opts.highWaterMark;
      this.readableHighWaterMark = opts.highWaterMark;
    }
    if (opts.autoDestroy !== undefined) {
      this._autoDestroy = opts.autoDestroy;
    }
    if (opts.read) {
      this._read = opts.read.bind(this);
    }
    if (opts.destroy) {
      this._destroy = opts.destroy.bind(this);
    }
  }
} as unknown as ReadableConstructor;

Object.setPrototypeOf(Readable.prototype, EventEmitter.prototype);

Readable.prototype._read = function _read(_size: number): void {};

Readable.prototype._destroy = function _destroy(
  err: Error | null,
  callback: (err?: Error | null) => void,
): void {
  callback(err);
};

// skips auto-flow logic so internal listeners don't trigger resume()
Readable.prototype._rawBind = function _rawBind(
  evt: string | symbol,
  fn: (...args: unknown[]) => void,
): any {
  EventEmitter.prototype.addListener.call(this, evt as string, fn);
  return this;
};

Readable.prototype.on = function on(
  evt: string | symbol,
  fn: (...args: unknown[]) => void,
): any {
  this._rawBind(evt, fn);
  if (evt === "data" && !this._active) {
    this.resume();
  }
  if (evt === "readable") {
    listenReadable(this);
  }
  // fire late 'end' listeners async (matches Node.js behavior)
  if (evt === "end" && this._endEmitted) {
    queueMicrotask(() => fn());
  } else if (evt === "end" && this._terminated && this._queue.length === 0 && !this._endFired) {
    this._endFired = true;
    queueMicrotask(() => {
      this._endEmitted = true;
      flushEncodedTail(this);
      this.emit("end");
      if (this._autoDestroy) {
        this.destroy();
      }
    });
  }
  return this;
};

Readable.prototype.addListener = function addListener(
  evt: string | symbol,
  fn: (...args: unknown[]) => void,
): any {
  return this.on(evt, fn);
};

Readable.prototype.once = function once(
  evt: string | symbol,
  fn: (...args: unknown[]) => void,
): any {
  if (evt === "end" && this._endEmitted) {
    queueMicrotask(() => fn());
    return this;
  }
  if (evt === "end" && this._terminated && this._queue.length === 0 && !this._endFired) {
    this._endFired = true;
    EventEmitter.prototype.once.call(this, evt as string, fn);
    queueMicrotask(() => {
      this._endEmitted = true;
      flushEncodedTail(this);
      this.emit("end");
      if (this._autoDestroy) {
        this.destroy();
      }
    });
    return this;
  }
  if (evt === "data" && !this._active) {
    EventEmitter.prototype.once.call(this, evt as string, fn);
    this.resume();
    return this;
  }
  if (evt === "readable") {
    EventEmitter.prototype.once.call(this, evt as string, fn);
    listenReadable(this);
    return this;
  }
  return EventEmitter.prototype.once.call(this, evt as string, fn);
};

Readable.prototype.push = function push(chunk: any): boolean {
  if (chunk === null) {
    this._terminated = true;
    notifyReadable(this);
    // Match Node: EOF is signaled but buffered data remains readable until drained.
    if (this._queue.length === 0) {
      this.readableEnded = true;
      this.readable = false;
      if (this._active && !this._endFired) {
        this._endFired = true;
        queueMicrotask(() => {
          this._endEmitted = true;
          flushEncodedTail(this);
          this.emit("end");
          // auto-destroy ('close') like the other end paths; a duplex waits
          // for its writable side, as in node
          if (this._autoDestroy && !(this.writable && !this.writableFinished)) {
            this.destroy();
          }
        });
      }
    }
    if (this._active) {
      this._drain();
    }
    return false;
  }

  if (this._objectMode) {
    this._queue.push(chunk);
  } else {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this._readableByteLength += bufferByteLength(bytes);
    this._queue.push(bytes);
  }

  if (this._active) {
    this._drain();
  }
  notifyReadable(this);
  return this._queue.length < this._highWaterMark;
};

Readable.prototype.unshift = function unshift(chunk: any): void {
  if (chunk === null) return;
  if (this._objectMode) {
    this._queue.unshift(chunk);
  } else {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this._readableByteLength += bufferByteLength(bytes);
    this._queue.unshift(bytes);
  }
};

Readable.prototype._drain = function _drain(): void {
  if (this._draining) return;
  this._draining = true;
  while (this._queue.length > 0 && this._active) {
    const item = this._queue.shift();
    if (!this._objectMode) {
      this._readableByteLength -= bufferByteLength(item);
    }
    this.readableDidRead = true;
    if (this._encoding && item instanceof Uint8Array) {
      const text = decodeChunk(this, item);
      // (a chunk that only held the start of a character: nothing yet)
      if (text !== null) this.emit("data", text);
    } else {
      this.emit("data", item);
    }
  }
  this._draining = false;
  if (this._terminated && this._queue.length === 0 && !this._endFired) {
    this.readableEnded = true;
    this.readable = false;
    this._endFired = true;
    queueMicrotask(() => {
      this._endEmitted = true;
      flushEncodedTail(this);
      this.emit("end");
      if (this._autoDestroy) {
        this.destroy();
      }
    });
  }
  if (!this._terminated && this._queue.length === 0 && this._active && !this._reading) {
    this._reading = true;
    queueMicrotask(() => {
      this._reading = false;
      if (!this._terminated && this._active) {
        this._read(this._highWaterMark);
      }
    });
  }
};

Readable.prototype.read = function read(amount?: number): any {
  this.readableDidRead = true;
  if (!this._reading && !this._terminated) {
    this._reading = true;
    this._read(amount ?? this._highWaterMark);
    this._reading = false;
  }

  if (this._queue.length === 0) { endReadable(this); return null; }

  if (this._objectMode) {
    const item = this._queue.shift();
    endReadable(this);
    return item;
  }

  // Node: read(0) returns null and does not consume the buffer
  if (amount === 0) return null;

  if (amount === undefined) {
    // one buffered Buffer: hand it over as is, like node (no concat copy)
    if (this._queue.length === 1 && Buffer.isBuffer(this._queue[0])) {
      this._readableByteLength = 0;
      const item = this._queue.shift();
      endReadable(this);
      return item;
    }
    const combined = Buffer.concat(this._queue as Uint8Array[]);
    this._readableByteLength = 0;
    this._queue.length = 0;
    endReadable(this);
    return combined;
  }

  const pieces: Uint8Array[] = [];
  let needed = amount;
  while (needed > 0 && this._queue.length > 0) {
    const front = this._queue[0] as Uint8Array;
    if (front.length <= needed) {
      pieces.push(this._queue.shift() as Uint8Array);
      this._readableByteLength -= front.length;
      needed -= front.length;
    } else {
      pieces.push(front.slice(0, needed));
      this._queue[0] = front.slice(needed);
      this._readableByteLength -= needed;
      needed = 0;
    }
  }
  endReadable(this);
  return pieces.length > 0 ? Buffer.concat(pieces) : null;
};

Readable.prototype.resume = function resume(): any {
  this._active = true;
  this.readableFlowing = true;
  this._drain();
  if (!this._terminated && this._queue.length === 0 && !this._reading) {
    this._reading = true;
    queueMicrotask(() => {
      this._reading = false;
      if (!this._terminated && this._active) {
        this._read(this._highWaterMark);
      }
    });
  }
  return this;
};

Readable.prototype.pause = function pause(): any {
  this._active = false;
  this.readableFlowing = false;
  return this;
};

Readable.prototype.isPaused = function isPaused(): boolean {
  return !this._active;
};

Readable.prototype.pipe = function pipe(target: any, options?: { end?: boolean }): any {
  const self = this;
  const onData = function onData(chunk: unknown) {
    // only an explicit `false` asks for a pause, as in Node: a replaced
    // write() that returns nothing (Vitest's renderer wraps process.stdout's)
    // would otherwise pause the source for a 'drain' that never comes
    const needDrain = target.write(chunk) === false;
    if (needDrain) {
      self.pause();
      target.once("drain", function onDrain() { self.resume(); });
    }
  };
  const onEnd = function onEnd() {
    if (options?.end !== false) target.end();
  };
  self.on("data", onData);
  self.on("end", onEnd);
  if (!self._pipeDests) self._pipeDests = [];
  self._pipeDests.push({ dest: target, onData, onEnd });
  self.resume();
  return target;
};

Readable.prototype.unpipe = function unpipe(target?: any): any {
  const dests: Array<{ dest: any; onData: Function; onEnd: Function }> =
    this._pipeDests || [];
  if (target) {
    const idx = dests.findIndex((d: any) => d.dest === target);
    if (idx !== -1) {
      this.removeListener("data", dests[idx].onData as any);
      this.removeListener("end", dests[idx].onEnd as any);
      dests.splice(idx, 1);
    }
  } else {
    for (const d of dests) {
      this.removeListener("data", d.onData as any);
      this.removeListener("end", d.onEnd as any);
    }
    this._pipeDests = [];
  }
  return this;
};

Readable.prototype.setEncoding = function setEncoding(enc: string): any {
  this._encoding = enc as BufferEncoding;
  return this;
};

Readable.prototype.close = function close(cb?: (err?: Error | null) => void): void {
  this.destroy();
  if (cb) cb(null);
};

Readable.prototype.destroy = function destroy(fault?: Error): any {
  if (this.destroyed) return this;
  this.destroyed = true;
  if (fault) this.errored = fault;

  this._destroy(fault ?? null, (err: Error | null | undefined) => {
    if (err && !fault) this.errored = err;
    this._queue.length = 0;
    this._readableByteLength = 0;
    this._terminated = true;
    this.readable = false;
    if (err || fault) this.emit("error", err || fault);
    this.closed = true;
    this.emit("close");
  });
  return this;
};

Readable.prototype.wrap = function wrap(oldStream: any): any {
  const self = this;
  oldStream.on("data", function onData(chunk: unknown) {
    self.push(chunk);
  });
  oldStream.on("end", function onEnd() {
    self.push(null);
  });
  oldStream.on("error", function onError(err: unknown) {
    self.destroy(err as Error);
  });
  return this;
};

Readable.prototype[Symbol.asyncIterator] = function asyncIterator(): AsyncIterableIterator<unknown> {
  const stream = this;
  const buffer: unknown[] = [];
  let done = false;
  let error: Error | null = null;
  let waiting: ((val: IteratorResult<unknown>) => void) | null = null;
  let waitingReject: ((err: Error) => void) | null = null;

  const onData = (chunk: unknown) => {
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      waitingReject = null;
      resolve({ value: chunk, done: false });
    } else {
      buffer.push(chunk);
    }
  };

  const onEnd = () => {
    done = true;
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      waitingReject = null;
      resolve({ value: undefined, done: true });
    }
    cleanup();
  };

  const onError = (...args: unknown[]) => {
    error = args[0] as Error;
    if (waitingReject) {
      const reject = waitingReject;
      waiting = null;
      waitingReject = null;
      reject(error);
    }
    cleanup();
  };

  const cleanup = () => {
    stream.removeListener("data", onData);
    stream.removeListener("end", onEnd);
    stream.removeListener("error", onError);
  };

  stream._rawBind("data", onData);
  stream._rawBind("end", onEnd);
  stream._rawBind("error", onError);
  if (!stream._active) stream.resume();

  return {
    next(): Promise<IteratorResult<unknown>> {
      if (buffer.length > 0) {
        return Promise.resolve({ value: buffer.shift(), done: false });
      }
      if (error) return Promise.reject(error);
      if (done) return Promise.resolve({ value: undefined, done: true });

      return new Promise<IteratorResult<unknown>>((resolve, reject) => {
        waiting = resolve;
        waitingReject = reject;
      });
    },
    return(): Promise<IteratorResult<unknown>> {
      cleanup();
      stream.destroy();
      return Promise.resolve({ value: undefined, done: true });
    },
    throw(err: Error): Promise<IteratorResult<unknown>> {
      cleanup();
      stream.destroy(err);
      return Promise.reject(err);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
};

Object.defineProperty(Readable.prototype, "readableLength", {
  get: function (this: any) {
    if (this._objectMode) return this._queue.length;
    return this._readableByteLength;
  },
  configurable: true,
});

Object.defineProperty(Readable.prototype, "readableEncoding", {
  get: function (this: any) {
    return this._encoding;
  },
  configurable: true,
});

Readable.toWeb = function toWeb(readable: any): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      readable.on("data", (chunk: unknown) => {
        const buf =
          chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk));
        controller.enqueue(buf);
      });
      readable.on("end", () => {
        controller.close();
      });
      readable.on("error", (err: unknown) => {
        controller.error(err);
      });
      readable.resume();
    },
    cancel() {
      readable.destroy();
    },
  });
};

Readable.fromWeb = function fromWeb(
  webStream: ReadableStream,
  opts?: { objectMode?: boolean; highWaterMark?: number },
): Readable {
  const reader = webStream.getReader();
  const stream = new Readable({
    ...opts,
    read() {
      reader.read().then(
        ({ value, done }: { value: any; done: boolean }) => {
          if (done) {
            stream.push(null);
          } else {
            stream.push(value);
          }
        },
        (err: Error) => {
          stream.destroy(err);
        },
      );
    },
  });
  return stream;
};

Readable.from = function from(
  source: Iterable<unknown> | AsyncIterable<unknown>,
  _opts?: { objectMode?: boolean; highWaterMark?: number },
): Readable {
  const stream = new Readable(_opts);
  (async () => {
    try {
      for await (const item of source as AsyncIterable<unknown>) {
        if (item !== null && item !== undefined) {
          const data = typeof item === "string" ? Buffer.from(item) : item;
          stream.push(data as Buffer);
        }
      }
      stream.push(null);
    } catch (err) {
      stream.destroy(err as Error);
    }
  })();
  return stream;
};

// Writable

export interface Writable extends EventEmitter {
  writable: boolean;
  writableEnded: boolean;
  writableFinished: boolean;
  writableNeedDrain: boolean;
  destroyed: boolean;
  closed: boolean;
  errored: Error | null;
  writableObjectMode: boolean;
  writableHighWaterMark: number;
  writableCorked: number;
  _writableState: any;
  _write(chunk: any, encoding: string, callback: (err?: Error | null) => void): void;
  _writev?(chunks: Array<{ chunk: any; encoding: string }>, callback: (err?: Error | null) => void): void;
  _final(callback: (err?: Error | null) => void): void;
  _destroy(err: Error | null, cb: (err?: Error | null) => void): void;
  readonly writableLength: number;
  write(chunk: any, encOrCb?: any, cb?: any): boolean;
  end(chunkOrCb?: any, encOrCb?: any, cb?: any): this;
  getBuffer(): Buffer;
  getBufferAsString(enc?: BufferEncoding): string;
  close(cb?: (err?: Error | null) => void): void;
  destroy(fault?: Error): this;
  cork(): void;
  uncork(): void;
  setDefaultEncoding(enc: string): this;
}

interface WritableConstructor {
  new (opts?: any): Writable;
  (this: any, opts?: any): void;
  prototype: any;
  toWeb(writable: Writable): WritableStream<Uint8Array>;
  fromWeb(webStream: WritableStream, opts?: any): Writable;
}

export const Writable = function Writable(this: any, opts?: any) {
  if (!this) return;
  EventEmitter.call(this);

  this._parts = [];
  this._closed = false;
  this._objectMode = false;
  this._highWaterMark = 16384;
  this._autoDestroy = true;
  this._corked = 0;
  this._corkedWrites = [];
  this._writableByteLength = 0;

  this.writable = true;
  this.writableEnded = false;
  this.writableFinished = false;
  this.writableNeedDrain = false;
  this.destroyed = false;
  this.closed = false;
  this.errored = null;
  this.writableObjectMode = false;
  this.writableHighWaterMark = 16384;
  this.writableCorked = 0;

  const self = this;
  this._writableState = {
    get objectMode() { return self._objectMode; },
    get highWaterMark() { return self._highWaterMark; },
    get finished() { return self.writableFinished; },
    set finished(v: boolean) { self.writableFinished = v; },
    get ended() { return self.writableEnded; },
    set ended(v: boolean) { self.writableEnded = v; },
    get destroyed() { return self.destroyed; },
    get errored() { return self.errored; },
    get closed() { return self.closed; },
    get corked() { return self._corked; },
    get length() { return self.writableLength; },
    get needDrain() { return self.writableNeedDrain; },
    writing: false,
    errorEmitted: false,
    emitClose: true,
    get autoDestroy() { return self._autoDestroy; },
    defaultEncoding: "utf8",
    finalCalled: false,
    ending: false,
    bufferedIndex: 0,
  };

  if (opts) {
    if (opts.objectMode) {
      this._objectMode = true;
      this.writableObjectMode = true;
      if (opts.highWaterMark === undefined) {
        this._highWaterMark = 16;
        this.writableHighWaterMark = 16;
      }
    }
    if (opts.highWaterMark !== undefined) {
      this._highWaterMark = opts.highWaterMark;
      this.writableHighWaterMark = opts.highWaterMark;
    }
    if (opts.autoDestroy !== undefined) {
      this._autoDestroy = opts.autoDestroy;
    }
    if (opts.write) {
      this._write = opts.write.bind(this);
    }
    if (opts.writev) {
      this._writev = opts.writev.bind(this);
    }
    if (opts.final) {
      this._final = opts.final.bind(this);
    }
    if (opts.destroy) {
      this._destroy = opts.destroy.bind(this);
    }
  }
} as unknown as WritableConstructor;

Object.setPrototypeOf(Writable.prototype, EventEmitter.prototype);

Writable.prototype._write = function _write(
  _chunk: any,
  _encoding: string,
  callback: (err?: Error | null) => void,
): void {
  callback(null);
};

Writable.prototype._final = function _final(
  callback: (err?: Error | null) => void,
): void {
  callback(null);
};

Writable.prototype._destroy = function _destroy(
  err: Error | null,
  callback: (err?: Error | null) => void,
): void {
  callback(err);
};

Writable.prototype.write = function write(
  chunk: any,
  encOrCb?: string | ((err?: Error | null) => void),
  cb?: (err?: Error | null) => void,
): boolean {
  if (this._closed) {
    const fault = new Error("write after end");
    if (typeof encOrCb === "function") {
      encOrCb(fault);
    } else if (cb) {
      cb(fault);
    }
    return false;
  }

  const encoding = typeof encOrCb === "string" ? encOrCb : "utf8";
  const callback = typeof encOrCb === "function" ? encOrCb : cb;

  // written chunks are not kept (node doesn't): only their size counts
  const size = this._objectMode ? 1 : bufferByteLength(chunk);
  this._writableByteLength += size;

  if (this._corked > 0) {
    this._corkedWrites.push({ chunk, encoding, callback, size });
    return this._writableByteLength < this._highWaterMark;
  }

  this._write(chunk, encoding, (err: Error | null | undefined) => {
    this._writableByteLength -= size;
    if (callback) callback(err);
    if (this.writableNeedDrain && this._writableByteLength < this._highWaterMark) {
      this.writableNeedDrain = false;
      this.emit("drain");
    }
  });

  const belowHWM = this._writableByteLength < this._highWaterMark;
  if (!belowHWM) {
    this.writableNeedDrain = true;
  }
  return belowHWM;
};

Writable.prototype.end = function end(
  chunkOrCb?: any,
  encOrCb?: any,
  cb?: () => void,
): any {
  if (typeof chunkOrCb === "function") {
    cb = chunkOrCb;
  } else if (chunkOrCb !== undefined) {
    this.write(chunkOrCb);
  }
  if (typeof encOrCb === "function") cb = encOrCb;

  this._closed = true;
  this.writable = false;
  this.writableEnded = true;

  const self = this;
  const doFinish = () => {
    self.writableFinished = true;
    self.emit("finish");
    if (self._autoDestroy) {
      self.closed = true;
      self.emit("close");
    }
    if (cb) cb();
  };

  queueMicrotask(() => {
    self._final((err: Error | null | undefined) => {
      if (err) {
        self.errored = err;
        self.emit("error", err);
        return;
      }
      doFinish();
    });
  });
  return this;
};

// (written chunks aren't retained: nothing to return)
Writable.prototype.getBuffer = function getBuffer(): Buffer {
  return Buffer.alloc(0);
};

Writable.prototype.getBufferAsString = function getBufferAsString(enc?: BufferEncoding): string {
  return this.getBuffer().toString(enc || "utf8");
};

Writable.prototype.close = function close(cb?: (err?: Error | null) => void): void {
  this.destroy();
  if (cb) cb(null);
};

Writable.prototype.destroy = function destroy(fault?: Error): any {
  if (this.destroyed) return this;
  this.destroyed = true;
  if (fault) this.errored = fault;

  this._destroy(fault ?? null, (err: Error | null | undefined) => {
    if (err && !fault) this.errored = err;
    this._parts.length = 0;
    this._corkedWrites.length = 0;
    this._writableByteLength = 0;
    this._closed = true;
    this.writable = false;
    if (err || fault) this.emit("error", err || fault);
    this.closed = true;
    this.emit("close");
  });
  return this;
};

Writable.prototype.cork = function cork(): void {
  this._corked++;
  this.writableCorked = this._corked;
};

Writable.prototype.uncork = function uncork(): void {
  if (this._corked > 0) {
    this._corked--;
    this.writableCorked = this._corked;
  }
  if (this._corked === 0 && this._corkedWrites.length > 0) {
    const writes = this._corkedWrites.splice(0);
    // a corked write counted toward the buffered length until it is done
    const settled = (size: number) => {
      this._writableByteLength -= size;
      if (this.writableNeedDrain && this._writableByteLength < this._highWaterMark) {
        this.writableNeedDrain = false;
        this.emit("drain");
      }
    };
    if (this._writev) {
      this._writev(
        writes.map((w: any) => ({ chunk: w.chunk, encoding: w.encoding })),
        (err: Error | null | undefined) => {
          for (const w of writes) {
            if (w.callback) w.callback(err);
          }
          settled(writes.reduce((n: number, w: any) => n + (w.size ?? 0), 0));
        },
      );
    } else {
      for (const w of writes) {
        this._write(w.chunk, w.encoding, (err: Error | null | undefined) => {
          if (w.callback) w.callback(err);
          settled(w.size ?? 0);
        });
      }
    }
  }
};

Writable.prototype.setDefaultEncoding = function setDefaultEncoding(_enc: string): any {
  return this;
};

Object.defineProperty(Writable.prototype, "writableLength", {
  get: function (this: any) {
    // objects in flight in object mode, bytes otherwise
    return this._writableByteLength;
  },
  configurable: true,
});

Writable.toWeb = function toWeb(writable: any): WritableStream<Uint8Array> {
  return new WritableStream({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        const ok = writable.write(chunk, (err?: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
        if (ok) resolve();
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        writable.end(() => resolve());
      });
    },
    abort(reason) {
      writable.destroy(
        reason instanceof Error ? reason : new Error(String(reason)),
      );
    },
  });
};

Writable.fromWeb = function fromWeb(
  webStream: WritableStream,
  opts?: { objectMode?: boolean; highWaterMark?: number },
): Writable {
  const writer = webStream.getWriter();
  return new Writable({
    ...opts,
    write(chunk: any, _encoding: string, callback: (err?: Error | null) => void) {
      writer.write(chunk).then(
        () => callback(null),
        (err: Error) => callback(err),
      );
    },
    final(callback: (err?: Error | null) => void) {
      writer.close().then(
        () => callback(null),
        (err: Error) => callback(err),
      );
    },
  });
};

// Duplex

export interface Duplex extends Readable {
  writable: boolean;
  writableEnded: boolean;
  writableFinished: boolean;
  writableNeedDrain: boolean;
  writableObjectMode: boolean;
  writableHighWaterMark: number;
  writableCorked: number;
  allowHalfOpen: boolean;
  _writableState: any;
  _write(chunk: any, encoding: string, callback: (err?: Error | null) => void): void;
  _writev?(chunks: Array<{ chunk: any; encoding: string }>, callback: (err?: Error | null) => void): void;
  _final(callback: (err?: Error | null) => void): void;
  readonly writableLength: number;
  write(chunk: any, encOrCb?: any, cb?: any): boolean;
  end(chunkOrCb?: any, encOrCb?: any, cb?: any): this;
  cork(): void;
  uncork(): void;
  setDefaultEncoding(enc: string): this;
}

interface DuplexConstructor {
  new (opts?: any): Duplex;
  (this: any, opts?: any): void;
  prototype: any;
  from(source: any, opts?: any): Duplex;
  toWeb(duplex: any): any;
  fromWeb(source: any, opts?: any): any;
}

export const Duplex = function Duplex(this: any, opts?: any) {
  if (!this) return;

  Readable.call(this, {
    objectMode: opts?.objectMode || opts?.readableObjectMode,
    highWaterMark: opts?.readableHighWaterMark ?? opts?.highWaterMark,
    autoDestroy: opts?.autoDestroy,
    read: opts?.read,
    destroy: opts?.destroy,
  });

  this._writeParts = [];
  this._writeClosed = false;
  this._writeObjectMode = false;
  this._writeHighWaterMark = 16384;
  this._writeAutoDestroy = true;
  this._duplexCorked = 0;
  this._duplexCorkedWrites = [];
  this._writableByteLen = 0;

  this.writable = true;
  this.writableEnded = false;
  this.writableFinished = false;
  this.writableNeedDrain = false;
  this.writableObjectMode = false;
  this.writableHighWaterMark = 16384;
  this.writableCorked = 0;
  this.allowHalfOpen = true;

  const self = this;
  this._writableState = {
    get objectMode() { return self._writeObjectMode; },
    get highWaterMark() { return self._writeHighWaterMark; },
    get finished() { return self.writableFinished; },
    set finished(v: boolean) { self.writableFinished = v; },
    get ended() { return self.writableEnded; },
    set ended(v: boolean) { self.writableEnded = v; },
    get destroyed() { return self.destroyed; },
    get errored() { return self.errored; },
    get closed() { return self.closed; },
    get corked() { return self._duplexCorked; },
    get length() { return self.writableLength; },
    get needDrain() { return self.writableNeedDrain; },
    writing: false,
    errorEmitted: false,
    emitClose: true,
    get autoDestroy() { return self._writeAutoDestroy; },
    defaultEncoding: "utf8",
    finalCalled: false,
    ending: false,
    bufferedIndex: 0,
  };

  if (opts) {
    if (opts.objectMode || opts.writableObjectMode) {
      this._writeObjectMode = true;
      this.writableObjectMode = true;
      if ((opts.writableHighWaterMark ?? opts.highWaterMark) === undefined) {
        this._writeHighWaterMark = 16;
        this.writableHighWaterMark = 16;
      }
    }
    if (opts.writableHighWaterMark !== undefined) {
      this._writeHighWaterMark = opts.writableHighWaterMark;
      this.writableHighWaterMark = opts.writableHighWaterMark;
    } else if (opts.highWaterMark !== undefined) {
      this._writeHighWaterMark = opts.highWaterMark;
      this.writableHighWaterMark = opts.highWaterMark;
    }
    if (opts.autoDestroy !== undefined) {
      this._writeAutoDestroy = opts.autoDestroy;
    }
    if (opts.allowHalfOpen !== undefined) {
      this.allowHalfOpen = opts.allowHalfOpen;
    }
    if (opts.write) {
      this._write = opts.write.bind(this);
    }
    if (opts.writev) {
      this._writev = opts.writev.bind(this);
    }
    if (opts.final) {
      this._final = opts.final.bind(this);
    }
  }
} as unknown as DuplexConstructor;

Object.setPrototypeOf(Duplex.prototype, Readable.prototype);

Duplex.prototype._write = function _write(
  _chunk: any,
  _encoding: string,
  callback: (err?: Error | null) => void,
): void {
  callback(null);
};

Duplex.prototype._final = function _final(
  callback: (err?: Error | null) => void,
): void {
  callback(null);
};

Duplex.prototype.write = function write(
  chunk: any,
  encOrCb?: string | ((err?: Error | null) => void),
  cb?: (err?: Error | null) => void,
): boolean {
  if (this._writeClosed) return false;
  const encoding = typeof encOrCb === "string" ? encOrCb : "utf8";
  const callback = typeof encOrCb === "function" ? encOrCb : cb;
  // written chunks are not kept (node doesn't): only their size counts
  const size = this._writeObjectMode ? 1 : bufferByteLength(chunk);
  this._writableByteLen += size;

  if (this._duplexCorked > 0) {
    this._duplexCorkedWrites.push({ chunk, encoding, callback, size });
    return this._writableByteLen < this._writeHighWaterMark;
  }

  this._write(chunk, encoding, (err: Error | null | undefined) => {
    this._writableByteLen -= size;
    if (callback) callback(err);
    if (this.writableNeedDrain && this._writableByteLen < this._writeHighWaterMark) {
      this.writableNeedDrain = false;
      this.emit("drain");
    }
  });

  const belowHWM = this._writableByteLen < this._writeHighWaterMark;
  if (!belowHWM) {
    this.writableNeedDrain = true;
  }
  return belowHWM;
};

Duplex.prototype.end = function end(
  chunkOrCb?: any,
  encOrCb?: any,
  cb?: () => void,
): any {
  if (typeof chunkOrCb === "function") {
    cb = chunkOrCb;
  } else if (chunkOrCb !== undefined) {
    this.write(chunkOrCb);
  }
  if (typeof encOrCb === "function") cb = encOrCb;

  this._writeClosed = true;
  this.writable = false;
  this.writableEnded = true;

  const self = this;
  const doFinish = () => {
    self.writableFinished = true;
    self.emit("finish");
    if (cb) cb();
  };

  queueMicrotask(() => {
    self._final((err: Error | null | undefined) => {
      if (err) {
        self.errored = err;
        self.emit("error", err);
        return;
      }
      doFinish();
    });
  });
  return this;
};

Duplex.prototype.cork = function cork(): void {
  this._duplexCorked++;
  this.writableCorked = this._duplexCorked;
};

Duplex.prototype.uncork = function uncork(): void {
  if (this._duplexCorked > 0) {
    this._duplexCorked--;
    this.writableCorked = this._duplexCorked;
  }
  if (this._duplexCorked === 0 && this._duplexCorkedWrites.length > 0) {
    const writes = this._duplexCorkedWrites.splice(0);
    // a corked write counted toward the buffered length until it is done
    const settled = (size: number) => {
      this._writableByteLen -= size;
      if (this.writableNeedDrain && this._writableByteLen < this._writeHighWaterMark) {
        this.writableNeedDrain = false;
        this.emit("drain");
      }
    };
    if (this._writev) {
      this._writev(
        writes.map((w: any) => ({ chunk: w.chunk, encoding: w.encoding })),
        (err: Error | null | undefined) => {
          for (const w of writes) {
            if (w.callback) w.callback(err);
          }
          settled(writes.reduce((n: number, w: any) => n + (w.size ?? 0), 0));
        },
      );
    } else {
      for (const w of writes) {
        this._write(w.chunk, w.encoding, (err: Error | null | undefined) => {
          if (w.callback) w.callback(err);
          settled(w.size ?? 0);
        });
      }
    }
  }
};

Duplex.prototype.setDefaultEncoding = function setDefaultEncoding(_enc: string): any {
  return this;
};

Object.defineProperty(Duplex.prototype, "writableLength", {
  get: function (this: any) {
    // objects in flight in object mode, bytes otherwise
    return this._writableByteLen;
  },
  configurable: true,
});

Duplex.from = function from(
  source: any,
  _opts?: { objectMode?: boolean; highWaterMark?: number },
): Duplex {
  const duplex = new Duplex();
  if (source instanceof ReadableStream) {
    const reader = source.getReader();
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) { duplex.push(null); break; }
          duplex.push(value);
        }
      } catch (err) {
        duplex.destroy(err as Error);
      }
    })();
  } else {
    (async () => {
      try {
        for await (const item of source as AsyncIterable<unknown>) {
          if (item !== null && item !== undefined) {
            const data = typeof item === "string" ? Buffer.from(item) : item;
            duplex.push(data as Buffer);
          }
        }
        duplex.push(null);
      } catch (err) {
        duplex.destroy(err as Error);
      }
    })();
  }
  return duplex;
};

Duplex.toWeb = function toWeb(duplex: any): any {
  if (duplex instanceof Duplex) {
    const readable = Readable.toWeb(duplex);
    const writable = Writable.toWeb(duplex as any);
    return { readable, writable };
  }
  return Readable.toWeb(duplex);
};

Duplex.fromWeb = function fromWeb(
  source: any,
  _opts?: Record<string, unknown>,
): any {
  if (source instanceof ReadableStream) {
    return Readable.fromWeb(source, _opts as { objectMode?: boolean; highWaterMark?: number });
  }
  const pair = source;
  const duplex = new Duplex();
  const reader = pair.readable.getReader();
  (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) { duplex.push(null); break; }
        duplex.push(value);
      }
    } catch (err) {
      duplex.destroy(err as Error);
    }
  })();
  return duplex;
};

// PassThrough

export interface PassThrough extends Duplex {}

interface PassThroughConstructor {
  new (opts?: any): PassThrough;
  (this: any, opts?: any): void;
  prototype: any;
}

export const PassThrough = function PassThrough(this: any, opts?: any) {
  if (!this) return;
  Duplex.call(this, opts);
} as unknown as PassThroughConstructor;

Object.setPrototypeOf(PassThrough.prototype, Duplex.prototype);

// its readable side ends with its writable side, like any Transform: without
// this nothing reading a PassThrough to the end (a child's output combined
// for readline, say) ever got 'end'
PassThrough.prototype._final = function _final(
  this: any,
  callback: (err?: Error | null) => void,
): void {
  callback(null);
  this.push(null);
};

PassThrough.prototype.write = function write(
  chunk: any,
  encOrCb?: string | ((err?: Error | null) => void),
  cb?: (err?: Error | null) => void,
): boolean {
  // a _write of its own replaces the pass-through, as it replaces
  // Transform's in node: fast-glob's static reader assigns one to a
  // PassThrough and pushes (then ends) from it; skipping it hung the glob
  if (this._write !== Duplex.prototype._write) {
    return Duplex.prototype.write.call(this, chunk, encOrCb, cb);
  }
  const stored =
    !this._writeObjectMode && !this._objectMode && typeof chunk === "string"
      ? Buffer.from(chunk)
      : chunk;
  this.push(stored);
  const callback = typeof encOrCb === "function" ? encOrCb : cb;
  if (callback) queueMicrotask(() => callback(null));
  return true;
};

// Transform

export interface Transform extends Duplex {
  _transform(chunk: any, encoding: string, done: (err?: Error | null, output?: any) => void): void;
  _flush(done: (err?: Error | null, output?: any) => void): void;
}

interface TransformConstructor {
  new (opts?: any): Transform;
  (this: any, opts?: any): void;
  prototype: any;
}

export const Transform = function Transform(this: any, opts?: any) {
  if (!this) return;
  Duplex.call(this, opts);
  this._flushed = false;

  if (opts) {
    if (opts.transform) {
      this._transform = opts.transform.bind(this);
    }
    if (opts.flush) {
      this._flush = opts.flush.bind(this);
    }
  }
} as unknown as TransformConstructor;

Object.setPrototypeOf(Transform.prototype, Duplex.prototype);

Transform.prototype.destroy = function destroy(fault?: Error): any {
  if (this.destroyed) return this;
  this._writeClosed = true;
  this.writable = false;
  this.writableNeedDrain = false;
  this._transformDestroyError = fault ?? Object.assign(
    new Error("Cannot call write after a stream was destroyed"),
    { code: "ERR_STREAM_DESTROYED" },
  );
  // Release buffered chunks immediately. Only completion callbacks and their
  // accounting remain until the active transform calls back, as in Node.
  this._transformCancelledWrites = (this._transformWrites ?? []).map(
    (entry: TransformWrite) => ({ callback: entry.callback, size: entry.size }),
  );
  this._transformWrites = [];
  this._transformEnd = undefined;
  Readable.prototype.destroy.call(this, fault);
  if (!this._transformBusy) queueMicrotask(() => finishDestroyedTransform(this));
  return this;
};

interface TransformWrite {
  stored: unknown;
  encoding: string;
  callback?: (err?: Error | null) => void;
  size: number;
}

function finishDestroyedTransform(stream: any): void {
  const writes: Array<Pick<TransformWrite, "callback" | "size">> = stream._transformCancelledWrites ?? [];
  stream._transformCancelledWrites = undefined;
  for (const entry of writes) {
    stream._writableByteLen -= entry.size;
    entry.callback?.(stream._transformDestroyError);
  }
  const end = stream._transformEndCallback;
  stream._transformEndCallback = undefined;
  const endError = stream.errored ?? Object.assign(
    new Error("Cannot call end after a stream was destroyed"),
    { code: "ERR_STREAM_DESTROYED" },
  );
  end?.(endError);
}

Transform.prototype._transform = function _transform(
  chunk: any,
  _encoding: string,
  done: (err?: Error | null, output?: any) => void,
): void {
  done(null, chunk);
};

Transform.prototype._flush = function _flush(
  done: (err?: Error | null, output?: any) => void,
): void {
  done(null);
};

// flush remaining transform data before terminating the readable side
Transform.prototype._final = function _final(
  callback: (err?: Error | null) => void,
): void {
  const self = this;
  const finish = () => {
    callback(null);
    self.push(null);
  };
  if (self._flushed) {
    finish();
    return;
  }
  self._flushed = true;
  self._flush((err: Error | null | undefined, output: any) => {
    if (err) {
      callback(err);
      return;
    }
    if (output !== undefined && output !== null) self.push(output);
    finish();
  });
};

Transform.prototype.write = function write(
  chunk: any,
  encOrCb?: string | ((err?: Error | null) => void),
  cb?: (err?: Error | null) => void,
): boolean {
  if (this._writeClosed || this.destroyed) return false;
  const stored =
    !this._writeObjectMode && !this._objectMode && typeof chunk === "string"
      ? Buffer.from(chunk)
      : chunk;
  const encoding = typeof encOrCb === "string" ? encOrCb : "utf8";
  const callback = typeof encOrCb === "function" ? encOrCb : cb;

  const size = this._writeObjectMode ? 1 : bufferByteLength(stored);
  this._writableByteLen += size;
  (this._transformWrites ??= []).push({ stored, encoding, callback, size });
  drainTransform(this);
  const belowHWM = this._writableByteLen < this._writeHighWaterMark;
  if (!belowHWM) this.writableNeedDrain = true;
  return belowHWM;
};

function drainTransform(stream: any): void {
  if (stream._transformDraining || stream._transformBusy || stream.destroyed) return;
  stream._transformDraining = true;
  while (!stream._transformBusy && stream._transformWrites?.length && !stream.destroyed) {
    const entry = stream._transformWrites.shift();
    stream._transformBusy = true;
    let called = false;
    stream._transform(entry.stored, entry.encoding, (err: Error | null | undefined, output: any) => {
      if (called) return;
      called = true;
      stream._transformBusy = false;
      stream._writableByteLen -= entry.size;
      if (stream.destroyed) {
        entry.callback?.(err ?? null);
        finishDestroyedTransform(stream);
        return;
      }
      if (err) {
        if (entry.callback) entry.callback(err);
        stream.destroy(err);
        return;
      }
      if (output !== undefined && output !== null) stream.push(output);
      if (entry.callback) entry.callback(null);
      if (stream.writableNeedDrain && stream._writableByteLen < stream._writeHighWaterMark) {
        stream.writableNeedDrain = false;
        stream.emit("drain");
      }
      if (!stream._transformDraining) drainTransform(stream);
    });
  }
  stream._transformDraining = false;
  if (!stream._transformBusy && !stream._transformWrites?.length && stream._transformEnd) {
    const finish = stream._transformEnd;
    stream._transformEnd = undefined;
    finish();
  }
}

Transform.prototype.end = function end(
  chunkOrCb?: any,
  encOrCb?: any,
  cb?: () => void,
): any {
  if (this._writeClosed) return this;
  let endCb = cb;
  if (chunkOrCb !== undefined && typeof chunkOrCb !== "function") {
    const encoding = typeof encOrCb === "string" ? encOrCb : undefined;
    if (typeof encOrCb === "function") endCb = encOrCb;
    this.write(chunkOrCb, encoding as any);
    chunkOrCb = endCb;
    encOrCb = undefined;
    endCb = undefined;
  } else if (typeof chunkOrCb === "function") {
    endCb = chunkOrCb;
  } else if (typeof encOrCb === "function") {
    endCb = encOrCb;
  }

  this._writeClosed = true;
  this.writable = false;
  this.writableEnded = true;
  this._transformEndCallback = endCb || chunkOrCb;
  this._transformEnd = () => {
    const callback = this._transformEndCallback;
    this._transformEndCallback = undefined;
    Duplex.prototype.end.call(this, callback);
  };
  drainTransform(this);
  return this;
};

// Stream (base class)

export interface Stream extends EventEmitter {
  pipe(dest: any): any;
}

interface StreamConstructor {
  new (): Stream;
  (this: any): void;
  prototype: any;
}

export const Stream = function Stream(this: any) {
  if (!this) return;
  EventEmitter.call(this);
} as unknown as StreamConstructor;

Object.setPrototypeOf(Stream.prototype, EventEmitter.prototype);

Stream.prototype.pipe = function pipe(dest: any): any {
  const src = this;
  const onData = (chunk: any) => {
    if (dest.write) dest.write(chunk);
  };
  src.on("data", onData);
  const onEnd = () => {
    if (dest.end) dest.end();
  };
  src.on("end", onEnd);
  // store for unpipe
  if (!src._pipeDests) src._pipeDests = [];
  src._pipeDests.push({ dest, onData, onEnd });
  return dest;
};

Stream.prototype.unpipe = function unpipe(dest?: any): any {
  const dests: Array<{ dest: any; onData: Function; onEnd: Function }> =
    this._pipeDests || [];
  if (dest) {
    const idx = dests.findIndex((d: any) => d.dest === dest);
    if (idx !== -1) {
      this.removeListener("data", dests[idx].onData as any);
      this.removeListener("end", dests[idx].onEnd as any);
      dests.splice(idx, 1);
    }
  } else {
    for (const d of dests) {
      this.removeListener("data", d.onData as any);
      this.removeListener("end", d.onEnd as any);
    }
    this._pipeDests = [];
  }
  return this;
};

export function addAbortSignal(
  signal: AbortSignal,
  stream: any,
): any {
  if (signal.aborted) {
    stream.destroy(new Error("The operation was aborted"));
  } else {
    const onAbort = () => {
      stream.destroy(new Error("The operation was aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const origDestroy = stream.destroy.bind(stream);
    stream.destroy = (err?: Error) => {
      signal.removeEventListener("abort", onAbort);
      return origDestroy(err);
    };
  }
  return stream;
}

// require('stream') compatibility -- attach all types as static properties
const StreamAny = Stream as unknown as Record<string, unknown>;
StreamAny.Readable = Readable;
StreamAny.Writable = Writable;
StreamAny.Duplex = Duplex;
StreamAny.Transform = Transform;
StreamAny.PassThrough = PassThrough;
StreamAny.Stream = Stream;
StreamAny.from = Readable.from;
StreamAny.addAbortSignal = addAbortSignal;

export function pipeline(...args: unknown[]): unknown {
  const cb =
    typeof args[args.length - 1] === "function"
      ? (args.pop() as (err?: Error | null) => void)
      : null;

  const streams = args as any[];
  if (streams.length < 2) {
    if (cb)
      setTimeout(
        () => cb(new Error("pipeline requires at least 2 streams")),
        0,
      );
    return streams[0];
  }

  // web ReadableStreams (like fetch response.body) don't have .pipe(), wrap them
  for (let i = 0; i < streams.length; i++) {
    const s = streams[i];
    if (
      s &&
      typeof s.getReader === "function" &&
      typeof s.pipe !== "function" &&
      typeof s.on !== "function"
    ) {
      streams[i] = Readable.fromWeb(s);
    }
  }

  let errorOccurred = false;
  const onError = (...errArgs: unknown[]) => {
    const err = errArgs[0] as Error;
    if (errorOccurred) return;
    errorOccurred = true;
    for (const s of streams) {
      if (typeof s.destroy === "function") {
        s.destroy();
      }
    }
    if (cb) cb(err);
  };

  for (let i = 0; i < streams.length - 1; i++) {
    const src = streams[i];
    const dest = streams[i + 1];
    if (typeof src.pipe === "function") {
      src.pipe(dest);
    }
    src.on("error", onError);
  }

  const last = streams[streams.length - 1];
  last.on("error", onError);

  if (cb && !errorOccurred) {
    const onFinish = () => {
      if (!errorOccurred) cb(null);
    };
    if (last instanceof Readable) {
      last.on("end", onFinish);
    } else {
      last.on("finish", onFinish);
    }
  }

  return last;
}

export function finished(
  stream: unknown,
  optsOrCb?: { error?: boolean } | ((err?: Error) => void),
  cb?: (err?: Error) => void,
): () => void {
  const done = typeof optsOrCb === "function" ? optsOrCb : cb;
  const s = stream as any;
  let called = false;

  const onDone = (err?: Error) => {
    if (called) return;
    called = true;
    if (done) done(err);
  };

  const cleanup = () => {
    s.removeListener("end", onEnd);
    s.removeListener("finish", onFinish);
    s.removeListener("error", onErr);
    s.removeListener("close", onClose);
  };

  const onEnd = () => { cleanup(); onDone(); };
  const onFinish = () => { cleanup(); onDone(); };
  const onErr = (err: Error) => { cleanup(); onDone(err); };
  const onClose = () => { cleanup(); onDone(); };

  s.on("end", onEnd);
  s.on("finish", onFinish);
  s.on("error", onErr);
  s.on("close", onClose);

  if (s.readableEnded || s.writableFinished) {
    queueMicrotask(() => onDone());
  }

  return cleanup;
}

let _defaultHighWaterMark = 16384;
let _defaultObjectHighWaterMark = 16;

export function getDefaultHighWaterMark(objectMode?: boolean): number {
  return objectMode ? _defaultObjectHighWaterMark : _defaultHighWaterMark;
}

export function setDefaultHighWaterMark(objectMode: boolean, value: number): void {
  if (objectMode) {
    _defaultObjectHighWaterMark = value;
  } else {
    _defaultHighWaterMark = value;
  }
}

export const promises = {
  pipeline: async (...streams: unknown[]): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      pipeline(...streams, (err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
  },
  finished: async (
    stream: unknown,
    opts?: { error?: boolean },
  ): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      finished(stream, opts, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  },
};

StreamAny.pipeline = pipeline;
StreamAny.finished = finished;
StreamAny.promises = promises;
StreamAny.getDefaultHighWaterMark = getDefaultHighWaterMark;
StreamAny.setDefaultHighWaterMark = setDefaultHighWaterMark;

export function compose(...streams: unknown[]): Duplex {
  if (streams.length === 0) {
    return new PassThrough() as unknown as Duplex;
  }

  for (const s of streams) {
    if (!s || typeof (s as any).pipe !== "function") {
      throw new TypeError("stream.compose: all arguments must be duplex/transform streams");
    }
  }

  // Wire stream0 → stream1 → … → streamN
  for (let i = 0; i < streams.length - 1; i++) {
    (streams[i] as any).pipe(streams[i + 1] as any);
  }

  const first = streams[0] as any;
  const last = streams[streams.length - 1] as any;

  const outer = new Duplex({
    write(chunk: any, enc: string, cb: (err?: Error | null) => void) {
      try {
        const ok = first.write(chunk, enc);
        if (ok === false) first.once("drain", () => cb());
        else queueMicrotask(() => cb());
      } catch (e) {
        cb(e as Error);
      }
    },
    final(cb: (err?: Error | null) => void) {
      try {
        first.end();
        queueMicrotask(() => cb());
      } catch (e) {
        cb(e as Error);
      }
    },
    read() {},
  }) as Duplex;

  last.on("data", (chunk: any) => {
    (outer as any).push(chunk);
  });
  last.on("end", () => {
    (outer as any).push(null);
  });
  last.on("error", (err: Error) => {
    (outer as any).destroy?.(err);
  });
  first.on("error", (err: Error) => {
    (outer as any).destroy?.(err);
  });

  return outer;
}

export function isReadable(stream: unknown): boolean {
  if (!stream || typeof stream !== "object") return false;
  const s = stream as any;
  if (typeof s.read !== "function") return false;
  if (s.destroyed) return false;
  if (s.readableEnded || s._terminated) return false;
  return true;
}

export function isWritable(stream: unknown): boolean {
  if (!stream || typeof stream !== "object") return false;
  const s = stream as any;
  if (typeof s.write !== "function") return false;
  if (s.destroyed) return false;
  if (s.writableEnded || s.writableFinished) return false;
  return true;
}

export function isDisturbed(stream: unknown): boolean {
  if (!stream || typeof stream !== "object") return false;
  const s = stream as any;
  return !!s.readableDidRead || !!s._reading;
}

export function isErrored(stream: unknown): boolean {
  if (!stream || typeof stream !== "object") return false;
  const s = stream as any;
  return s.errored != null;
}

// objects with a destroy() of their own that doesn't set `destroyed`
const destroyedByUs = new WeakSet<object>();

/** null when it isn't a stream. */
export function isDestroyed(stream: unknown): boolean | null {
  const s = stream as any;
  const isStream =
    s && (s._readableState || s._writableState || (typeof s.on === "function" && (typeof s.write === "function" || typeof s.pipe === "function")));
  if (!isStream) return null;
  return !!(s.destroyed || destroyedByUs.has(s) || (s._writableState || s._readableState)?.destroyed);
}

/** Ends any kind of stream at once: with an AbortError if it wasn't done yet. */
export function destroy(stream: unknown, err?: Error | null): void {
  const s = stream as any;
  if (!s || isDestroyed(s)) return;
  if (!err && ((s.readable === true && isReadable(s)) || (s.writable === true && isWritable(s)))) {
    err = Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
  }
  if (typeof s.destroy === "function") s.destroy(err);
  else if (typeof s.close === "function") s.close();
  else {
    queueMicrotask(() => {
      if (err) s.emit("error", err);
      queueMicrotask(() => s.emit("close"));
    });
  }
  if (!s.destroyed) destroyedByUs.add(s);
}

/** One of two connected streams: what is written to it is read from the other. */
class DuplexSide extends (Duplex as unknown as new (opts?: any) => any) {
  #other: DuplexSide | null = null;
  // the writes of the other side that wait until this side reads
  #waiting: Array<() => void> = [];

  static connect(a: DuplexSide, b: DuplexSide): void {
    a.#other = b;
    b.#other = a;
  }

  _read(): void {
    for (const callback of this.#waiting.splice(0)) callback();
  }

  _write(chunk: any, _encoding: string, callback: () => void): void {
    if (chunk.length === 0) {
      queueMicrotask(callback);
      return;
    }
    this.#other!.push(chunk);
    this.#other!.#waiting.push(callback);
  }

  _final(callback: () => void): void {
    this.#other!.on("end", () => {
      callback();
      if (this.readableEnded) this.destroy();
    });
    this.#other!.push(null);
  }
}

withName("DuplexSide", DuplexSide);

export function duplexPair(options?: object): [Duplex, Duplex] {
  const sides = [new DuplexSide(options), new DuplexSide(options)] as const;
  DuplexSide.connect(...sides);
  return sides as unknown as [Duplex, Duplex];
}

StreamAny.compose = compose;
StreamAny.isDestroyed = isDestroyed;
StreamAny.destroy = destroy;
StreamAny.duplexPair = duplexPair;
StreamAny.isReadable = isReadable;
StreamAny.isWritable = isWritable;
StreamAny.isDisturbed = isDisturbed;
StreamAny.isErrored = isErrored;

(Readable as any).isDisturbed = isDisturbed;
(Readable as any).isReadable = isReadable;

export default Stream;
