// Stream polyfill -- Readable, Writable, Duplex, Transform, PassThrough, pipeline, finished.
// Uses function constructors (not classes) so Readable.call(this) works for pre-ES6 inheritance.

import { asyncDisposeSymbol } from "../helpers/dispose-symbols.js";
import { EventEmitter } from "./events.js";
import { Buffer } from "./buffer.js";
import { StringDecoder } from "./string_decoder.js";
import { withName } from "../helpers/class-names.js";
import { isExitSentinel } from "../helpers/event-loop.js";
import { invalidArgType, nodeError, requireFunction, requireObject, requireSignal } from "../helpers/argument-errors.js";
import {
  abortError,
  canRead,
  canWrite,
  destroyStream,
  isDestroyed as wasDestroyed,
  isNodeStream,
  isReadableStream,
  onAbort,
} from "../helpers/stream-checks.js";
import { compose as composeStreams, duplexFrom, readableFrom, type StreamClasses } from "../helpers/stream-compose.js";
import { endOfStream, type FinishedOptions } from "../helpers/stream-finished.js";
import * as operators from "../helpers/stream-operators.js";
import { readableFromWeb, readableToWeb, writableFromWeb, writableToWeb } from "../helpers/stream-web.js";
import { pipelineImpl, type PipelineOptions, type StreamKinds } from "../helpers/stream-pipeline.js";

type Callback = (error?: Error | null) => void;

// how much a stream holds before it asks to wait: bytes, or objects
let defaultHighWaterMark = 65536;
let defaultObjectHighWaterMark = 16;

export function getDefaultHighWaterMark(objectMode?: boolean): number {
  return objectMode ? defaultObjectHighWaterMark : defaultHighWaterMark;
}

export function setDefaultHighWaterMark(objectMode: boolean, value: number): void {
  if (objectMode) defaultObjectHighWaterMark = value;
  else defaultHighWaterMark = value;
}

/** The size of a chunk that isn't an object: bytes, or characters when it is decoded. */
const sizeOf = (chunk: any): number => chunk?.length ?? 0;

// Stream: the base class, and how streams worked before Readable and Writable

export interface Stream extends EventEmitter {
  pipe(dest: any, options?: { end?: boolean }): any;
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
Object.setPrototypeOf(Stream, EventEmitter);

/** Hears of it before the program does. (Emitters of old packages can't do that.) */
function listenFirst(emitter: any, name: string, listener: (...args: any[]) => void): void {
  if (typeof emitter.prependListener === "function") emitter.prependListener(name, listener);
  else emitter.on(name, listener);
}

Stream.prototype.pipe = function pipe(target: any, options?: { end?: boolean }): any {
  const source = this;
  let ended = false;
  const onData = (chunk: any) => {
    if (target.writable !== false && target.write(chunk) === false) source.pause?.();
  };
  const onDrain = () => {
    if (source.readable) source.resume?.();
  };
  const onEnd = () => {
    if (ended) return;
    ended = true;
    target.end();
  };
  const onClose = () => {
    if (ended) return;
    ended = true;
    target.destroy?.();
  };
  const onError = function (this: any, error: unknown) {
    cleanup();
    if (this.listenerCount("error") === 0) this.emit("error", error);
  };
  const ends = options?.end !== false && !target._isStdio;
  const cleanup = () => {
    source.removeListener("data", onData);
    target.removeListener("drain", onDrain);
    source.removeListener("end", onEnd);
    source.removeListener("close", onClose);
    source.removeListener("error", onError);
    target.removeListener("error", onError);
    source.removeListener("end", cleanup);
    source.removeListener("close", cleanup);
    target.removeListener("close", cleanup);
  };
  source.on("data", onData);
  target.on("drain", onDrain);
  if (ends) {
    source.on("end", onEnd);
    source.on("close", onClose);
  }
  listenFirst(source, "error", onError);
  listenFirst(target, "error", onError);
  source.on("end", cleanup);
  source.on("close", cleanup);
  target.on("close", cleanup);
  target.emit("pipe", source);
  return target;
};

// Reading

/** Emits 'end' when all was read. */
function endReading(stream: any): void {
  if (!stream._terminated || stream._queue.length || stream._endFired || stream.destroyed) return;
  stream._endFired = true;
  queueMicrotask(() => {
    // (something was put back)
    if (stream._queue.length) {
      stream._endFired = false;
      return;
    }
    if (stream.errored || stream._endEmitted) return;
    stream._endEmitted = true;
    stream.readableEnded = true;
    stream.readable = false;
    stream.emit("end");
    const writes = stream._writableState;
    if (stream.writable && stream.allowHalfOpen === false) stream.end();
    // a duplex waits for its writable side
    else if (stream._autoDestroy && (!writes || stream.writableFinished)) stream.destroy();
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
  stream._active = false;
  stream.readableFlowing = false;
  notifyReadable(stream);
  // Lazy producers must be started even when no data listener enables flow.
  stream._asked = false;
  queueMicrotask(() => {
    if (!stream._asked && !stream.destroyed && !stream._terminated) stream.read(0);
  });
}

/** Asks the source for more, unless it is still busy with the last question. */
function askForMore(stream: any): void {
  if (stream._reading || stream._terminated || stream.destroyed) return;
  if (stream._constructing) {
    stream._askedEarly = true;
    return;
  }
  stream._reading = stream._asked = stream._started = true;
  try {
    stream._read(stream._highWaterMark);
  } catch (error) {
    if (isExitSentinel(error)) throw error;
    stream.destroy(error);
  }
}

// A source that answers at once is asked in a loop, as in Node: a microtask for
// each chunk would take most of the time.
function keepReading(stream: any): void {
  stream._wantsMore = true;
  if (stream._flowing) return;
  stream._flowing = true;
  queueMicrotask(() => {
    while (stream._wantsMore && stream._active && stream._queue.length === 0) {
      stream._wantsMore = false;
      askForMore(stream);
    }
    stream._flowing = false;
  });
}

// Opening first: a stream with a _construct waits for it before anything else.
function construct(stream: any): void {
  if (typeof stream._construct !== "function") return;
  stream._constructing = true;
  queueMicrotask(() => {
    let called = false;
    const done = (error?: Error | null) => {
      if (called) return;
      called = true;
      stream._constructing = false;
      if (error) stream.destroy(error);
      else if (!stream.destroyed) {
        if (stream._writableState) writeWaiting(stream);
        if (stream._askedEarly) askForMore(stream);
      }
      stream._destroyLater?.(error);
    };
    try {
      stream._construct(done);
    } catch (error) {
      done(error as Error);
    }
  });
}

function emitError(stream: any, error: unknown): void {
  for (const state of [stream._readableState, stream._writableState]) if (state) state.errorEmitted = true;
  stream.emit("error", error);
}

/** What destroy() does for every kind of stream; `clear` forgets what it still holds. */
function destroyWith(stream: any, fault: Error | null | undefined, clear?: () => void): void {
  stream.destroyed = true;
  if (fault) stream.errored = fault;
  // (when opening it failed too, that is the reason)
  const run = (late?: Error | null) => {
    if (late && !fault) stream.errored = fault = late;
    let called = false;
    stream._destroy(fault ?? null, (error: Error | null | undefined) => {
      if (called) return;
      called = true;
      if (error && !fault) stream.errored = error;
      clear?.();
      stream.closed = true;
      // (who destroys a stream can still start to listen after that)
      queueMicrotask(() => {
        try {
          // (a _destroy that doesn't pass it on keeps an error to itself)
          if (error) emitError(stream, error);
        } finally {
          if (stream._emitClose) stream.emit("close");
        }
      });
    });
  };
  if (stream._constructing) stream._destroyLater = run;
  else run();
}

/** Makes a stream that was ended or destroyed usable again, as process.stdout always is. */
function undestroy(this: any): void {
  const reads = this._readableState;
  const writes = this._writableState;
  this.destroyed = this.closed = false;
  this.errored = null;
  if (reads) {
    this.readable = reads.readable;
    this.readableEnded = this._terminated = this._endFired = this._endEmitted = !reads.readable;
    this.readableAborted = this._reading = reads.errorEmitted = false;
  }
  if (writes) {
    this.writable = writes.writable;
    this.writableEnded = this.writableFinished = !writes.writable;
    writes.finalCalled = writes.errorEmitted = false;
  }
}

export interface Readable extends Stream {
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
  _destroy(err: Error | null, cb: Callback): void;
  _undestroy(): void;
  _construct?(cb: Callback): void;
  readonly readableLength: number;
  readonly readableEncoding: BufferEncoding | null;
  _rawBind(evt: string | symbol, fn: (...args: unknown[]) => void): this;
  on(evt: string | symbol, fn: (...args: any[]) => void): this;
  addListener(evt: string | symbol, fn: (...args: any[]) => void): this;
  once(evt: string | symbol, fn: (...args: any[]) => void): this;
  push(chunk: any, encoding?: string): boolean;
  unshift(chunk: any): void;
  read(amount?: number): any;
  resume(): this;
  pause(): this;
  isPaused(): boolean;
  pipe(target: any, options?: { end?: boolean }): any;
  unpipe(target?: any): this;
  setEncoding(enc: string): this;
  close(cb?: Callback): void;
  destroy(fault?: Error): this;
  wrap(oldStream: EventEmitter): this;
  iterator(options?: { destroyOnReturn?: boolean }): AsyncIterableIterator<any>;
  [Symbol.asyncIterator](): AsyncIterableIterator<any>;
  map(fn: (value: any, options: any) => unknown, options?: object): Readable;
  filter(fn: (value: any, options: any) => unknown, options?: object): Readable;
  flatMap(fn: (value: any, options: any) => unknown, options?: object): Readable;
  drop(limit: number, options?: object): Readable;
  take(limit: number, options?: object): Readable;
  compose(stream: unknown, options?: { signal?: AbortSignal }): Duplex;
  forEach(fn: (value: any, options: any) => unknown, options?: object): Promise<void>;
  toArray(options?: object): Promise<any[]>;
  some(fn: (value: any, options: any) => unknown, options?: object): Promise<boolean>;
  every(fn: (value: any, options: any) => unknown, options?: object): Promise<boolean>;
  find(fn: (value: any, options: any) => unknown, options?: object): Promise<any>;
  reduce(fn: (previous: any, value: any, options: any) => unknown, initial?: any, options?: object): Promise<any>;
}

interface ReadableConstructor {
  new (opts?: any): Readable;
  (this: any, opts?: any): void;
  prototype: any;
  toWeb(readable: Readable): ReadableStream<Uint8Array>;
  fromWeb(webStream: ReadableStream, opts?: any): Readable;
  from(source: Iterable<unknown> | AsyncIterable<unknown>, opts?: any): Readable;
  wrap(source: any, opts?: any): Readable;
}

// (called without `new`, these make a stream all the same)
export const Readable = function Readable(this: any, opts?: any) {
  if (!(this instanceof (Readable as any))) return new (Readable as any)(opts);
  Stream.call(this);
  startReading(this, opts ?? {});
  construct(this);
} as unknown as ReadableConstructor;

/** What a program can give as options, instead of methods. (zlib's own "flush" is a number) */
function takeMethods(self: any, opts: any, names: string[]): void {
  for (const name of names) {
    if (typeof opts?.[name] === "function") self[`_${name}`] = opts[name];
  }
}

function startReading(self: any, opts: any): void {
  const objectMode = !!opts.objectMode;
  const highWaterMark = opts.highWaterMark ?? getDefaultHighWaterMark(objectMode);

  self._queue = [];
  self._terminated = false;
  self._active = false;
  self._endFired = false;
  self._endEmitted = false;
  self._objectMode = objectMode;
  self._reading = false;
  self._highWaterMark = highWaterMark;
  self._autoDestroy = opts.autoDestroy !== false;
  self._emitClose = opts.emitClose !== false;
  self._decoder = null;
  self._readableSize = 0;
  self._draining = false;
  self._resuming = false;
  // whether it was asked for anything yet: until then nothing comes at once
  self._started = false;

  self.readable = true;
  self.readableEnded = false;
  self.readableFlowing = null;
  self.destroyed = false;
  self.closed = false;
  self.errored = null;
  self.readableObjectMode = objectMode;
  self.readableHighWaterMark = highWaterMark;
  self.readableDidRead = false;
  self.readableAborted = false;

  // libraries read this, and some write to it (byline turns on objectMode here)
  self._readableState = {
    readable: true,
    get objectMode() { return self._objectMode; },
    set objectMode(v: boolean) { self._objectMode = self.readableObjectMode = v; },
    get highWaterMark() { return self._highWaterMark; },
    set highWaterMark(v: number) { self._highWaterMark = self.readableHighWaterMark = v; },
    get ended() { return self._terminated; },
    set ended(v: boolean) { self._terminated = v; },
    get endEmitted() { return self._endEmitted; },
    set endEmitted(v: boolean) { self._endEmitted = v; },
    get flowing() { return self.readableFlowing; },
    set flowing(v: boolean | null) { self.readableFlowing = v; },
    get reading() { return self._reading; },
    set reading(v: boolean) { self._reading = v; },
    get length() { return self.readableLength; },
    get buffer() { return self._queue; },
    get decoder() { return self._decoder; },
    get encoding() { return self.readableEncoding; },
    get destroyed() { return self.destroyed; },
    set destroyed(v: boolean) { self.destroyed = v; },
    get errored() { return self.errored; },
    get closed() { return self.closed; },
    get pipes() { return (self._pipeDests ?? []).map(({ dest }: { dest: unknown }) => dest); },
    awaitDrainWriters: null,
    multiAwaitDrain: false,
    readableListening: false,
    resumeScheduled: false,
    paused: true,
    get emitClose() { return self._emitClose; },
    get autoDestroy() { return self._autoDestroy; },
    defaultEncoding: "utf8",
    needReadable: false,
    emittedReadable: false,
    errorEmitted: false,
    readingMore: false,
    dataEmitted: false,
  };

  if (opts.encoding) self.setEncoding(opts.encoding);
  takeMethods(self, opts, ["read", "destroy", "construct"]);
  if (opts.signal) addAbortSignal(opts.signal, self);
}

Object.setPrototypeOf(Readable.prototype, Stream.prototype);
Object.setPrototypeOf(Readable, Stream);

Readable.prototype._read = function _read(_size: number): void {};

Readable.prototype._destroy = function _destroy(err: Error | null, callback: Callback): void {
  callback(err);
};

Readable.prototype._undestroy = undestroy;

// skips auto-flow logic so internal listeners don't trigger resume()
Readable.prototype._rawBind = function _rawBind(
  evt: string | symbol,
  fn: (...args: unknown[]) => void,
): any {
  EventEmitter.prototype.addListener.call(this, evt as string, fn);
  return this;
};

/** 'end' was emitted: not for a Duplex without a side to read from. */
const endedBefore = (stream: any): boolean => stream._endEmitted && stream._readableState.readable;

/** What happens when someone starts to listen for an event. */
function startListening(stream: any, evt: string | symbol): void {
  // (not when it was paused on purpose)
  if (evt === "data") {
    if (!stream._active && stream.readableFlowing !== false) stream.resume();
  } else if (evt === "readable") listenReadable(stream);
  // nothing is left to read: 'end' can't come from that any more
  else if (evt === "end") endReading(stream);
}

Readable.prototype.on = function on(evt: string | symbol, fn: (...args: unknown[]) => void): any {
  this._rawBind(evt, fn);
  // fire late 'end' listeners async (matches Node.js behavior)
  if (evt === "end" && endedBefore(this)) queueMicrotask(() => fn());
  else startListening(this, evt);
  return this;
};

Readable.prototype.addListener = function addListener(
  evt: string | symbol,
  fn: (...args: unknown[]) => void,
): any {
  return this.on(evt, fn);
};

// without anyone who waits for 'readable', it can flow again

function stopListening(stream: any): void {
  queueMicrotask(() => {
    if (stream.listenerCount("readable") || stream._active) return;
    stream.readableFlowing = null;
    if (stream.listenerCount("data")) stream.resume();
  });
}

Readable.prototype.removeListener = Readable.prototype.off = function removeListener(
  evt: string | symbol,
  fn: (...args: unknown[]) => void,
): any {
  Stream.prototype.removeListener.call(this, evt, fn);
  if (evt === "readable") stopListening(this);
  return this;
};

Readable.prototype.removeAllListeners = function removeAllListeners(evt?: string | symbol): any {
  // (who removes them all may not give a name, which is not the name undefined)
  Stream.prototype.removeAllListeners.apply(this, arguments);
  if (evt === "readable" || evt === undefined) stopListening(this);
  return this;
};

/** A plain Uint8Array (or other view) as a Buffer of the same memory. */
const toBuffer = (chunk: any): any =>
  ArrayBuffer.isView(chunk) && !Buffer.isBuffer(chunk)
    ? Buffer.from(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength)
    : chunk;

/** A chunk as the queue holds it: text when there is an encoding. */
function toStored(stream: any, chunk: any, encoding: string | undefined, atFront: boolean): any {
  const decoder: StringDecoder | null = stream._decoder;
  if (stream._objectMode) return decoder && chunk instanceof Uint8Array ? decoder.write(chunk) : chunk;
  if (typeof chunk === "string") {
    if (decoder?.encoding === (encoding ?? "utf8")) return chunk;
    chunk = Buffer.from(chunk, encoding as BufferEncoding);
  } else chunk = toBuffer(chunk);
  if (!decoder || !Buffer.isBuffer(chunk)) return chunk;
  // (what is put back comes before what the decoder keeps)
  return atFront ? chunk.toString(decoder.encoding) : decoder.write(chunk);
}

/** Adds a chunk to the queue, unless it is empty. */
function store(stream: any, chunk: any, encoding: string | undefined, atFront: boolean): boolean {
  const stored = toStored(stream, chunk, encoding, atFront);
  if (!stream._objectMode) {
    const size = sizeOf(stored);
    if (stored == null || (size === 0 && stored.length === 0)) return false;
    stream._readableSize += size;
  }
  if (atFront) stream._queue.unshift(stored);
  else stream._queue.push(stored);
  return true;
}

Readable.prototype.push = function push(chunk: any, encoding?: string): boolean {
  this._reading = false;
  if (this.destroyed) return false;
  if (chunk === null) {
    if (this._terminated) return false;
    // what the decoder still keeps
    const rest = this._decoder?.end();
    if (rest) {
      this._queue.push(rest);
      this._readableSize += rest.length;
    }
    this._terminated = true;
    notifyReadable(this);
    // Match Node: EOF is signaled but buffered data remains readable until drained.
    if (this._active) this._drain();
    return false;
  }
  if (this._terminated && (this._objectMode || chunk?.length)) {
    const error = nodeError(Error, "ERR_STREAM_PUSH_AFTER_EOF", "stream.push() after EOF");
    if (this._autoDestroy) this.destroy(error);
    else emitError(this, error);
    return false;
  }
  const first = this._queue.length === 0;
  if (store(this, chunk, encoding, false)) {
    if (first && this._started) this._resuming = false;
    if (this._active) this._drain();
    notifyReadable(this);
  } else if (this._active || this.listenerCount("readable")) {
    // nothing yet, or half a character: it is asked again
    queueMicrotask(() => askForMore(this));
  }
  const { readableLength } = this;
  return readableLength < this._highWaterMark || readableLength === 0;
};

Readable.prototype.unshift = function unshift(chunk: any, encoding?: string): void {
  if (chunk !== null) store(this, chunk, encoding, true);
};

Readable.prototype._drain = function _drain(): void {
  if (this._draining || this._resuming) return;
  this._draining = true;
  try {
    while (this._queue.length > 0 && this._active) {
      const item = this._queue.shift();
      if (!this._objectMode) this._readableSize -= sizeOf(item);
      this.readableDidRead = true;
      this.emit("data", item);
    }
  } finally {
    // (a listener that throws doesn't stop the stream)
    this._draining = false;
  }
  endReading(this);
  if (this._active && !this._terminated && this._queue.length === 0) keepReading(this);
};

/** Takes `amount` bytes (or characters) from the queue, or all. */
function takeFrom(stream: any, amount: number | undefined): Uint8Array | string {
  const queue: any[] = stream._queue;
  const join = (pieces: any[]) =>
    pieces.length === 1 ? pieces[0] : typeof pieces[0] === "string" ? pieces.join("") : Buffer.concat(pieces);
  if (amount === undefined || amount >= stream._readableSize) {
    stream._readableSize = 0;
    return join(queue.splice(0));
  }
  const pieces: any[] = [];
  let needed = amount;
  stream._readableSize -= amount;
  while (needed > 0) {
    const front = queue[0];
    if (front.length <= needed) {
      pieces.push(queue.shift());
      needed -= front.length;
    } else {
      pieces.push(front.slice(0, needed));
      queue[0] = front.slice(needed);
      needed = 0;
    }
  }
  return join(pieces);
}

Readable.prototype.read = function read(amount?: number): any {
  const size = this.readableLength;
  const wanted = this._objectMode ? (amount === 0 ? 0 : 1) : Math.min(amount ?? size, size);
  if (size === 0 || size - wanted < this._highWaterMark) askForMore(this);

  // Node: read(0) returns null and does not consume the buffer
  if (this._queue.length === 0 || amount === 0) {
    endReading(this);
    return null;
  }
  // less than was asked: it waits for the rest, unless that won't come
  if (!this._objectMode && amount !== undefined && amount > this._readableSize && !this._terminated) return null;
  return take(this, amount);
};

function take(stream: any, amount: number | undefined): any {
  const item = stream._objectMode ? stream._queue.shift() : takeFrom(stream, amount);
  stream.readableDidRead = true;
  endReading(stream);
  if (stream.listenerCount("data")) stream.emit("data", item);
  return item;
}

// A little later, as in Node: who listens for 'data' can add other listeners first.
Readable.prototype.resume = function resume(): any {
  if (this._active) return this;
  // (who waits for 'readable' reads it)
  if (this.listenerCount("readable")) return this;
  this._active = true;
  this.readableFlowing = true;
  if (this._resuming) return this;
  this._resuming = true;
  queueMicrotask(() => {
    this._resuming = false;
    this.emit("resume");
    this._drain();
  });
  return this;
};

Readable.prototype.pause = function pause(): any {
  const flowed = this.readableFlowing !== false;
  this._active = false;
  this.readableFlowing = false;
  if (flowed) this.emit("pause");
  return this;
};

Readable.prototype.isPaused = function isPaused(): boolean {
  return this.readableFlowing === false;
};

interface Pipe {
  dest: any;
  /** Lets go of the target, which then can't pause the source any more. */
  stop(): void;
}

Readable.prototype.pipe = function pipe(target: any, options?: { end?: boolean }): any {
  const source = this;
  // the targets that are full: it waits for all of them
  const full: Set<unknown> = (source._fullTargets ??= new Set());

  const onDrain = () => {
    if (!full.delete(target) || full.size > 0) return;
    source._active = source.readableFlowing = true;
    source._drain();
  };
  const wait = () => {
    full.add(target);
    source.pause();
  };
  const onData = (chunk: unknown) => {
    // only an explicit `false` asks for a pause, as in Node: a replaced
    // write() that returns nothing (Vitest's renderer wraps process.stdout's)
    // would otherwise pause the source for a 'drain' that never comes
    if (target.write(chunk) === false) wait();
  };
  const ends = options?.end !== false && !target._isStdio;
  const onEnd = () => {
    if (ends) target.end();
    else source.unpipe(target);
  };
  const onDone = () => source.unpipe(target);
  const onError = (error: unknown) => {
    source.unpipe(target);
    target.removeListener("error", onError);
    if (target.listenerCount("error") === 0) target.emit("error", error);
  };
  const entry: Pipe = {
    dest: target,
    stop() {
      source.removeListener("data", onData);
      source.removeListener("end", onEnd);
      for (const [name, listener] of listeners) target.removeListener(name, listener);
      onDrain();
    },
  };
  const listeners: Array<[string, (...args: any[]) => void]> = [
    ["drain", onDrain],
    ["close", onDone],
    ["finish", onDone],
  ];

  (source._pipeDests ??= []).push(entry);
  for (const [name, listener] of listeners) target.on(name, listener);
  if (typeof target.prependListener === "function") {
    target.prependListener("error", onError);
    listeners.push(["error", onError]);
  }
  source._rawBind("data", onData);
  source.on("end", onEnd);
  target.emit?.("pipe", source);
  if (target.writableNeedDrain === true) wait();
  else source.resume();
  return target;
};

Readable.prototype.unpipe = function unpipe(target?: any): any {
  const pipes: Pipe[] = this._pipeDests ?? [];
  const stopped = target ? pipes.filter(({ dest }) => dest === target).slice(0, 1) : [...pipes];
  if (stopped.length === 0) return this;
  this._pipeDests = pipes.filter((entry) => !stopped.includes(entry));
  for (const entry of stopped) entry.stop();
  if (this._pipeDests.length === 0) this.pause();
  for (const { dest } of stopped) dest.emit?.("unpipe", this, { hasUnpiped: false });
  return this;
};

Readable.prototype.setEncoding = function setEncoding(enc: string): any {
  const decoder = new StringDecoder(enc);
  this._decoder = decoder;
  // what is there already
  const waiting: any[] = this._queue.splice(0);
  this._readableSize = 0;
  for (const chunk of waiting) {
    const text = chunk instanceof Uint8Array ? decoder.write(chunk) : chunk;
    if (text === "") continue;
    this._queue.push(text);
    this._readableSize += sizeOf(text);
  }
  return this;
};

Readable.prototype.close = function close(cb?: Callback): void {
  this.destroy();
  if (cb) cb(null);
};

Readable.prototype.destroy = function destroy(fault?: Error): any {
  if (this.destroyed) return this;
  this.readable = false;
  this.readableAborted = this._readableState.readable && !this._endEmitted;
  destroyWith(this, fault, () => {
    this._queue.length = 0;
    this._readableSize = 0;
  });
  return this;
};

Readable.prototype.wrap = function wrap(oldStream: any): any {
  // the old stream waits while nobody reads
  let paused = false;
  oldStream.on("data", (chunk: unknown) => {
    if (!this.push(chunk) && oldStream.pause) {
      paused = true;
      oldStream.pause();
    }
  });
  oldStream.on("end", () => this.push(null));
  oldStream.on("error", (err: Error) => this.destroy(err));
  oldStream.on("close", () => this.destroy());
  oldStream.on("destroy", () => this.destroy());
  this._read = () => {
    if (paused && oldStream.resume) {
      paused = false;
      oldStream.resume();
    }
  };
  // what it has besides the methods of a stream can be used from here too
  for (const key of Object.keys(oldStream)) {
    if (this[key] === undefined && typeof oldStream[key] === "function") this[key] = oldStream[key].bind(oldStream);
  }
  return this;
};

/** The next chunk as it was pushed: read() would join what is there. */
function readChunk(stream: any): any {
  const queue: any[] = stream._queue;
  const size = () => (stream._objectMode ? undefined : queue[0].length);
  if (queue.length > 0) return stream.read(size());
  stream.read(0);
  return queue.length > 0 ? take(stream, size()) : null;
}

async function* iterate(stream: any, options?: { destroyOnReturn?: boolean }): AsyncGenerator<unknown> {
  let ended = false;
  let error: unknown;
  let wake: (() => void) | undefined;
  const onReadable = () => wake?.();
  stream.on("readable", onReadable);
  const cleanup = endOfStream(stream, { writable: false }, (problem) => {
    error = problem;
    ended = true;
    wake?.();
  });
  try {
    while (true) {
      const chunk = stream.destroyed ? null : readChunk(stream);
      if (chunk !== null) yield chunk;
      else if (error) throw error;
      else if (ended) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  } finally {
    stream.removeListener("readable", onReadable);
    cleanup();
    if (!ended && options?.destroyOnReturn !== false) stream.destroy();
  }
}

Readable.prototype.iterator = function iterator(options?: { destroyOnReturn?: boolean }): AsyncGenerator<unknown> {
  if (options !== undefined) requireObject(options, "options");
  return iterate(this, options);
};

Readable.prototype[Symbol.asyncIterator] = function asyncIterator(): AsyncGenerator<unknown> {
  return iterate(this);
};

Readable.prototype[asyncDisposeSymbol] = function asyncDispose(): Promise<null> {
  const error = this.destroyed || this.readableEnded ? null : abortError();
  return new Promise((resolve, reject) => {
    endOfStream(this, null, (problem) => (problem && problem !== error ? reject(problem) : resolve(null)));
    this.destroy(error);
  });
};

for (const name of ["map", "filter", "flatMap", "drop", "take"] as const) {
  const operator = operators[name] as (...args: unknown[]) => AsyncGenerator<unknown>;
  Readable.prototype[name] = withName(name, function (this: any, ...args: unknown[]) {
    return Readable.from(operator.apply(this, args));
  });
}
for (const name of ["forEach", "toArray", "some", "every", "find", "reduce"] as const) {
  Readable.prototype[name] = operators[name];
}

Readable.prototype.compose = function compose(stream: unknown, options?: { signal?: AbortSignal }): Duplex {
  if (options != null) requireObject(options, "options");
  if (options?.signal != null) requireSignal(options.signal, "options.signal");
  const composed = composeStreams(classes(), [this, stream]);
  return options?.signal ? addAbortSignal(options.signal, composed) : composed;
};

Object.defineProperty(Readable.prototype, "readableLength", {
  get: function (this: any) {
    if (this._objectMode) return this._queue.length;
    return this._readableSize;
  },
  configurable: true,
});

Object.defineProperty(Readable.prototype, "readableEncoding", {
  get: function (this: any) {
    return this._decoder?.encoding ?? null;
  },
  configurable: true,
});

Readable.toWeb = function toWeb(readable: any, options?: { strategy?: QueuingStrategy }): ReadableStream<any> {
  return readableToWeb(readable, options);
};

Readable.fromWeb = function fromWeb(webStream: ReadableStream, options?: object): Readable {
  return readableFromWeb(Readable, webStream, options);
};

Readable.from = function from(source: Iterable<unknown> | AsyncIterable<unknown>, opts?: object): Readable {
  return readableFrom(Readable, source, opts);
};

Readable.wrap = function wrap(source: any, options?: object): Readable {
  return new Readable({
    objectMode: source.readableObjectMode ?? source.objectMode ?? true,
    ...options,
    destroy(error: Error | null, callback: Callback) {
      destroyStream(source, error);
      callback(error);
    },
  }).wrap(source);
};

// Writing

interface Write {
  chunk: any;
  encoding: string;
  callback?: Callback;
  size: number;
}

/** What is being written, and what waits for that. */
class WritableState {
  #stream: any;
  writable = true;
  objectMode: boolean;
  highWaterMark: number;
  /** bytes, or objects, that aren't written yet */
  length = 0;
  corked = 0;
  draining = false;
  /** what _write() is busy with, or what _writev() is */
  current: Write | Write[] | undefined;
  /** still in the call to _write() */
  sync = false;
  buffered: Write[] = [];
  /** how many of `buffered` are gone (shift() is slow when it is long) */
  bufferedIndex = 0;
  onFinished: Callback[] = [];
  finalCalled = false;
  errorEmitted = false;
  decodeStrings: boolean;
  defaultEncoding: string;
  autoDestroy: boolean;

  constructor(stream: any, opts: any, objectMode: boolean, highWaterMark: number) {
    this.#stream = stream;
    this.objectMode = objectMode;
    this.highWaterMark = highWaterMark;
    this.decodeStrings = opts.decodeStrings !== false;
    this.defaultEncoding = opts.defaultEncoding ?? "utf8";
    this.autoDestroy = opts.autoDestroy !== false;
  }

  get writing(): boolean { return this.current !== undefined; }
  get finished(): boolean { return this.#stream.writableFinished; }
  set finished(value: boolean) { this.#stream.writableFinished = value; }
  get ended(): boolean { return this.#stream.writableEnded; }
  set ended(value: boolean) { this.#stream.writableEnded = value; }
  get ending(): boolean { return this.#stream.writableEnded; }
  get destroyed(): boolean { return this.#stream.destroyed; }
  set destroyed(value: boolean) { this.#stream.destroyed = value; }
  get errored(): Error | null { return this.#stream.errored; }
  get closed(): boolean { return this.#stream.closed; }
  get needDrain(): boolean { return this.#stream.writableNeedDrain; }
  get emitClose(): boolean { return this.#stream._emitClose; }
  get bufferedRequestCount(): number { return this.buffered.length - this.bufferedIndex; }

  getBuffer(): Write[] {
    return this.buffered.slice(this.bufferedIndex);
  }

  /** The first write that waits. */
  takeOne(): Write {
    const first = this.buffered[this.bufferedIndex++];
    if (this.bufferedIndex === this.buffered.length || this.bufferedIndex === 1024) this.buffered = this.takeAll();
    return first;
  }

  takeAll(): Write[] {
    const all = this.getBuffer();
    this.buffered = [];
    this.bufferedIndex = 0;
    return all;
  }

  /** What _write() calls when it is done. */
  readonly onWrite = (error?: Error | null): void => {
    const { current, sync } = this;
    // (it was called before)
    if (!current) return;
    this.current = undefined;
    const writes = Array.isArray(current) ? current : undefined;
    if (writes) for (const { size } of writes) this.length -= size;
    else this.length -= (current as Write).size;

    if (writes ? writes.some(({ callback }) => callback) : (current as Write).callback) {
      const tell = () => {
        for (const { callback } of writes ?? [current as Write]) callback?.(error ?? null);
      };
      // never inside the call to write()
      if (sync) queueMicrotask(tell);
      else tell();
    }
    const stream = this.#stream;
    if (error) {
      failWriting(stream, error);
      return;
    }
    if (stream.writableNeedDrain && this.length === 0 && !stream.writableEnded && !stream.destroyed) {
      stream.writableNeedDrain = false;
      stream.emit("drain");
    }
    writeWaiting(stream);
  };
}
withName("WritableState", WritableState);

function startWriting(self: any, opts: any, objectMode: boolean, highWaterMark: number): void {
  self.writable = true;
  self.writableEnded = false;
  self.writableFinished = false;
  self.writableNeedDrain = false;
  self.writableObjectMode = objectMode;
  self.writableHighWaterMark = highWaterMark;
  self._writableState = new WritableState(self, opts, objectMode, highWaterMark);

  takeMethods(self, opts, ["write", "writev", "final"]);
}

const destroyedError = (action: string) =>
  nodeError(Error, "ERR_STREAM_DESTROYED", `Cannot call ${action} after a stream was destroyed`);

// _write gets one chunk at a time: the next one waits until it is done

function writeOne(stream: any, state: WritableState, write: Write): void {
  state.current = write;
  state.sync = true;
  stream._write(write.chunk, write.encoding, state.onWrite);
  state.sync = false;
}

function writeMany(stream: any, state: WritableState, writes: Write[]): void {
  state.current = writes;
  state.sync = true;
  stream._writev(writes.map(({ chunk, encoding }) => ({ chunk, encoding })), state.onWrite);
  state.sync = false;
}

function writeWaiting(stream: any): void {
  const state: WritableState = stream._writableState;
  if (state.draining) return;
  state.draining = true;
  while (!state.writing && !state.corked && !stream._constructing && !stream.destroyed) {
    const waiting = state.bufferedRequestCount;
    if (waiting === 0) break;
    if (waiting > 1 && stream._writev) writeMany(stream, state, state.takeAll());
    else writeOne(stream, state, state.takeOne());
  }
  state.draining = false;
  finishWriting(stream, state);
}

/** 'finish', once all is written. */
function finishWriting(stream: any, state: WritableState): void {
  if (!stream.writableEnded || state.finalCalled || state.writing || state.bufferedRequestCount > 0) return;
  if (stream._constructing || stream.destroyed) return;
  state.finalCalled = true;
  let called = false;
  const done = (error?: Error | null): void => {
    if (called) return;
    called = true;
    if (error) {
      for (const callback of state.onFinished.splice(0)) callback(error);
      failWriting(stream, error);
      return;
    }
    if (stream.errored || stream.destroyed) return;
    stream.emit("prefinish");
    queueMicrotask(() => {
      if (stream.errored || stream.destroyed) return;
      stream.writableFinished = true;
      for (const callback of state.onFinished.splice(0)) callback(null);
      stream.emit("finish");
      const reads = stream._readableState;
      if (state.autoDestroy && (!reads || stream._endEmitted || !reads.readable)) stream.destroy();
    });
  };
  // (right away, so that a Transform can be read from after end(), like a Hash)
  try {
    stream._final(done);
  } catch (error) {
    if (isExitSentinel(error)) throw error;
    done(error as Error);
  }
}

function failWriting(stream: any, error: Error): void {
  if (stream.destroyed) return;
  if (stream._writableState.autoDestroy) stream.destroy(error);
  else {
    stream.errored ??= error;
    emitError(stream, error);
  }
}

/** Tells those who wait for a write or the end that it won't come. */
function dropWrites(stream: any, state: WritableState): void {
  const { errored } = stream;
  for (const { callback, size } of state.takeAll()) {
    state.length -= size;
    callback?.(errored ?? destroyedError("write"));
  }
  for (const callback of state.onFinished.splice(0)) callback(errored ?? destroyedError("end"));
}

function write(this: any, chunk: any, encOrCb?: string | Callback | null, cb?: Callback): boolean {
  const state: WritableState = this._writableState;
  const callback = typeof encOrCb === "function" ? encOrCb : cb;
  let encoding = typeof encOrCb === "string" ? encOrCb : state.defaultEncoding;
  if (chunk === null) throw nodeError(TypeError, "ERR_STREAM_NULL_VALUES", "May not write null values to stream");

  const refused = this.writableEnded
    ? nodeError(Error, "ERR_STREAM_WRITE_AFTER_END", "write after end")
    : this.destroyed
      ? destroyedError("write")
      : undefined;
  if (refused) {
    if (callback) queueMicrotask(() => callback(refused));
    return false;
  }

  if (!state.objectMode) {
    if (typeof chunk === "string") {
      if (state.decodeStrings && encoding !== "buffer") {
        chunk = Buffer.from(chunk, encoding as BufferEncoding);
        encoding = "buffer";
      }
    } else {
      if (!ArrayBuffer.isView(chunk)) {
        throw invalidArgType("chunk", "of type string or an instance of Buffer, TypedArray, or DataView", chunk);
      }
      chunk = toBuffer(chunk);
      encoding = "buffer";
    }
  }
  // written chunks are not kept (node doesn't): only their size counts
  const size = state.objectMode ? 1 : sizeOf(chunk);
  const entry: Write = { chunk, encoding, callback, size };
  state.length += size;
  if (state.writing || state.corked || state.bufferedRequestCount > 0 || this._constructing) state.buffered.push(entry);
  else writeOne(this, state, entry);

  const belowHWM = state.length < state.highWaterMark;
  if (!belowHWM) this.writableNeedDrain = true;
  return belowHWM && !this.destroyed;
}

function end(this: any, chunkOrCb?: any, encOrCb?: string | Callback | null, cb?: Callback): any {
  const state: WritableState = this._writableState;
  let chunk = chunkOrCb;
  if (typeof chunkOrCb === "function") {
    cb = chunkOrCb;
    chunk = undefined;
  } else if (typeof encOrCb === "function") cb = encOrCb;
  if (chunk != null) this.write(chunk, typeof encOrCb === "string" ? encOrCb : undefined);

  // what was held back with cork() goes out first
  if (state.corked) {
    state.corked = 1;
    this.uncork();
  }

  const refused = this.writableFinished
    ? nodeError(Error, "ERR_STREAM_ALREADY_FINISHED", "Cannot call end after a stream was finished")
    : this.destroyed
      ? destroyedError("end")
      : undefined;
  if (typeof cb === "function") {
    const callback = cb;
    if (refused) queueMicrotask(() => callback(this.errored ?? refused));
    else state.onFinished.push(callback);
  }
  if (!refused && !this.writableEnded) {
    this.writableEnded = true;
    this.writable = false;
    this.writableNeedDrain = false;
    finishWriting(this, state);
  }
  return this;
}

function cork(this: any): void {
  this._writableState.corked++;
}

function uncork(this: any): void {
  const state: WritableState = this._writableState;
  if (state.corked === 0) return;
  state.corked--;
  if (state.corked === 0) writeWaiting(this);
}

const writingMethods = {
  write,
  end,
  cork,
  uncork,
  setDefaultEncoding(this: any, encoding: string): any {
    this._writableState.defaultEncoding = encoding.toLowerCase();
    return this;
  },
  _write(this: any, chunk: any, encoding: string, callback: Callback): void {
    if (this._writev) this._writev([{ chunk, encoding }], callback);
    else callback(null);
  },
  _final(callback: Callback): void {
    callback(null);
  },
};

const writingGetters: Record<string, (this: any) => unknown> = {
  // objects in flight in object mode, bytes otherwise
  writableLength() {
    return this._writableState.length;
  },
  writableCorked() {
    return this._writableState.corked;
  },
  writableAborted() {
    return this._writableState.writable && this.destroyed && !this.writableFinished;
  },
};

function addWritingTo(prototype: any): void {
  for (const [name, method] of Object.entries(writingMethods)) {
    Object.defineProperty(prototype, name, { value: withName(name, method), writable: true, configurable: true });
  }
  for (const [name, get] of Object.entries(writingGetters)) {
    Object.defineProperty(prototype, name, { get, configurable: true });
  }
}

export interface Writable extends Stream {
  writable: boolean;
  writableEnded: boolean;
  writableFinished: boolean;
  writableNeedDrain: boolean;
  destroyed: boolean;
  closed: boolean;
  errored: Error | null;
  writableObjectMode: boolean;
  writableHighWaterMark: number;
  readonly writableCorked: number;
  readonly writableAborted: boolean;
  _writableState: any;
  _write(chunk: any, encoding: string, callback: Callback): void;
  _writev?(chunks: Array<{ chunk: any; encoding: string }>, callback: Callback): void;
  _final(callback: Callback): void;
  _destroy(err: Error | null, cb: Callback): void;
  _undestroy(): void;
  _construct?(cb: Callback): void;
  readonly writableLength: number;
  write(chunk: any, encOrCb?: any, cb?: any): boolean;
  end(chunkOrCb?: any, encOrCb?: any, cb?: any): this;
  getBuffer(): Buffer;
  getBufferAsString(enc?: BufferEncoding): string;
  close(cb?: Callback): void;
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

// what instanceof does for a class that doesn't say otherwise
const inheritsFrom = (Type: unknown, object: unknown): boolean =>
  Function.prototype[Symbol.hasInstance].call(Type, object);

export const Writable = function Writable(this: any, opts?: any) {
  // (a Duplex counts as a Writable, but has to inherit from Duplex)
  if (!(this instanceof (Duplex as any)) && !inheritsFrom(Writable, this)) return new (Writable as any)(opts);
  Stream.call(this);
  const given = opts ?? {};
  this._emitClose = given.emitClose !== false;
  this.destroyed = false;
  this.closed = false;
  this.errored = null;
  const objectMode = !!given.objectMode;
  startWriting(this, given, objectMode, given.highWaterMark ?? getDefaultHighWaterMark(objectMode));
  if (given.destroy) this._destroy = given.destroy;
  if (given.construct) this._construct = given.construct;
  if (given.signal) addAbortSignal(given.signal, this);
  construct(this);
} as unknown as WritableConstructor;

Object.setPrototypeOf(Writable.prototype, Stream.prototype);
Object.setPrototypeOf(Writable, Stream);

// a Duplex is a Writable too, though it can only inherit from Readable
Object.defineProperty(Writable, Symbol.hasInstance, {
  value(this: unknown, object: any) {
    if (inheritsFrom(this, object)) return true;
    return this === Writable && object?._writableState instanceof WritableState;
  },
});

addWritingTo(Writable.prototype);

Writable.prototype._destroy = function _destroy(err: Error | null, callback: Callback): void {
  callback(err);
};

Writable.prototype._undestroy = undestroy;

// (it can only be written to, but what has pipe() counts as a stream)
Writable.prototype.pipe = function pipe(): void {
  const error = nodeError(Error, "ERR_STREAM_CANNOT_PIPE", "Cannot pipe, not readable");
  queueMicrotask(() => failWriting(this, error));
};

// (written chunks aren't retained: nothing to return)
Writable.prototype.getBuffer = function getBuffer(): Buffer {
  return Buffer.alloc(0);
};

Writable.prototype.getBufferAsString = function getBufferAsString(enc?: BufferEncoding): string {
  return this.getBuffer().toString(enc || "utf8");
};

Writable.prototype.close = function close(cb?: Callback): void {
  this.destroy();
  if (cb) cb(null);
};

Writable.prototype.destroy = function destroy(fault?: Error): any {
  if (this.destroyed) return this;
  this.writable = false;
  destroyWith(this, fault);
  queueMicrotask(() => dropWrites(this, this._writableState));
  return this;
};

Writable.toWeb = function toWeb(writable: any): WritableStream<any> {
  return writableToWeb(writable);
};

Writable.fromWeb = function fromWeb(webStream: WritableStream, options?: object): Writable {
  return writableFromWeb(Writable, webStream, options);
};

// Duplex

export interface Duplex extends Readable {
  writable: boolean;
  writableEnded: boolean;
  writableFinished: boolean;
  writableNeedDrain: boolean;
  writableObjectMode: boolean;
  writableHighWaterMark: number;
  readonly writableCorked: number;
  readonly writableAborted: boolean;
  allowHalfOpen: boolean;
  _writableState: any;
  _write(chunk: any, encoding: string, callback: Callback): void;
  _writev?(chunks: Array<{ chunk: any; encoding: string }>, callback: Callback): void;
  _final(callback: Callback): void;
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
  if (!(this instanceof (Duplex as any))) return new (Duplex as any)(opts);
  Stream.call(this);
  const given = opts ?? {};
  startReading(this, {
    ...given,
    objectMode: given.objectMode || given.readableObjectMode,
    highWaterMark: given.highWaterMark ?? given.readableHighWaterMark,
    signal: undefined,
  });
  const objectMode = !!(given.objectMode || given.writableObjectMode);
  startWriting(
    this,
    given,
    objectMode,
    given.highWaterMark ?? given.writableHighWaterMark ?? getDefaultHighWaterMark(objectMode),
  );
  this.allowHalfOpen = given.allowHalfOpen !== false;

  // one side can be missing
  if (given.readable === false) {
    this._readableState.readable = false;
    this.readable = false;
    this.readableEnded = this._terminated = this._endFired = this._endEmitted = true;
  }
  if (given.writable === false) {
    this._writableState.writable = false;
    this.writable = false;
    this.writableEnded = this.writableFinished = true;
  }
  if (given.signal) addAbortSignal(given.signal, this);
  construct(this);
} as unknown as DuplexConstructor;

Object.setPrototypeOf(Duplex.prototype, Readable.prototype);
Object.setPrototypeOf(Duplex, Readable);

addWritingTo(Duplex.prototype);

Duplex.prototype.destroy = function destroy(fault?: Error): any {
  if (this.destroyed) return this;
  this.writable = false;
  Readable.prototype.destroy.call(this, fault);
  queueMicrotask(() => dropWrites(this, this._writableState));
  return this;
};

const classes = (): StreamClasses => ({ Readable, Writable, Duplex, PassThrough }) as unknown as StreamClasses;
const kinds: StreamKinds = {
  get PassThrough() {
    return PassThrough as StreamKinds["PassThrough"];
  },
  duplexFrom: (source) => duplexFrom(classes(), source),
};

Duplex.from = function from(source: any): Duplex {
  return duplexFrom(classes(), source);
};

Duplex.toWeb = function toWeb(duplex: any): { readable: ReadableStream; writable: WritableStream } {
  return { readable: readableToWeb(duplex), writable: writableToWeb(duplex) };
};

Duplex.fromWeb = function fromWeb(source: any, options?: Record<string, unknown>): any {
  if (isReadableStream(source)) return Readable.fromWeb(source, options);
  return duplexFrom(classes(), {
    readable: Readable.fromWeb(source.readable, options),
    writable: Writable.fromWeb(source.writable, options),
  });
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
  if (!(this instanceof (Transform as any))) return new (Transform as any)(opts);
  takeMethods(this, opts, ["transform", "flush"]);
  Duplex.call(this, opts);
  this._started = true;
  // with a _final of its own, it flushes after that
  if (this._final !== Transform.prototype._final) {
    this.on("prefinish", () => {
      Transform.prototype._final.call(this, (error: Error | null | undefined) => {
        if (error) this.destroy(error);
      });
    });
  }
} as unknown as TransformConstructor;

Object.setPrototypeOf(Transform.prototype, Duplex.prototype);
Object.setPrototypeOf(Transform, Duplex);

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

Transform.prototype._write = function _write(chunk: any, encoding: string, callback: Callback): void {
  const before = this.readableLength;
  this._transform(chunk, encoding, (error: Error | null | undefined, output: any) => {
    if (error || this.destroyed) {
      callback(error);
      return;
    }
    if (output !== undefined && output !== null) this.push(output);
    // full: the next chunk waits until this one is read
    const length = this.readableLength;
    if (this.writableEnded || length === before || length < this._highWaterMark) callback();
    else this._waitingWrite = callback;
  });
};

Transform.prototype._read = function _read(): void {
  const callback = this._waitingWrite;
  if (!callback) return;
  this._waitingWrite = undefined;
  callback();
};

// flush remaining transform data before terminating the readable side
Transform.prototype._final = function _final(callback: Callback): void {
  this._flush((error: Error | null | undefined, output: any) => {
    if (error) {
      callback(error);
      return;
    }
    if (output !== undefined && output !== null) this.push(output);
    this.push(null);
    callback();
  });
};

// PassThrough

export interface PassThrough extends Transform {}

interface PassThroughConstructor {
  new (opts?: any): PassThrough;
  (this: any, opts?: any): void;
  prototype: any;
}

export const PassThrough = function PassThrough(this: any, opts?: any) {
  if (!(this instanceof (PassThrough as any))) return new (PassThrough as any)(opts);
  Transform.call(this, opts);
} as unknown as PassThroughConstructor;

Object.setPrototypeOf(PassThrough.prototype, Transform.prototype);
Object.setPrototypeOf(PassThrough, Transform);

PassThrough.prototype._transform = function _transform(
  chunk: any,
  _encoding: string,
  done: (err?: Error | null, output?: any) => void,
): void {
  done(null, chunk);
};

// What works with any stream

export function addAbortSignal(signal: AbortSignal, stream: any): any {
  requireSignal(signal, "signal");
  if (!isNodeStream(stream)) {
    throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", 'The "stream" argument must be an instance of Stream');
  }
  const abort = () => stream.destroy(abortError(signal.reason));
  if (signal.aborted) abort();
  else endOfStream(stream, null, onAbort(signal, abort));
  return stream;
}

export function pipeline(...streams: unknown[]): any {
  const callback = streams.pop();
  requireFunction(callback, "streams[stream.length - 1]");
  return pipelineImpl(kinds, streams, callback);
}

export function finished(stream: unknown, options?: FinishedOptions | Callback | null, callback?: Callback): () => void {
  return endOfStream(stream, options, callback);
}

// (not async: the last argument is what tells options from a stream)
const isPipelineOptions = (value: any): value is PipelineOptions =>
  !!value && typeof value === "object" && !isNodeStream(value) &&
  !value[Symbol.asyncIterator] && !value[Symbol.iterator] && !("getReader" in value) && !("getWriter" in value) &&
  !("readable" in value && "writable" in value);

export const promises = {
  pipeline(...streams: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const last = streams[streams.length - 1];
      const options = isPipelineOptions(last) ? (streams.pop() as PipelineOptions) : undefined;
      pipelineImpl(kinds, streams, (error, value) => (error ? reject(error) : resolve(value)), options);
    });
  },
  finished(stream: unknown, options?: FinishedOptions & { cleanup?: boolean }): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = endOfStream(stream, options, (error) => {
        if (options?.cleanup) cleanup();
        if (error) reject(error);
        else resolve();
      });
    });
  },
};

export function compose(...streams: unknown[]): Duplex {
  return composeStreams(classes(), streams);
}

export function isReadable(stream: unknown): boolean | null {
  return typeof (stream as any)?.readable === "boolean" ? canRead(stream) : null;
}

export function isWritable(stream: unknown): boolean | null {
  return typeof (stream as any)?.writable === "boolean" ? canWrite(stream) : null;
}

export function isDisturbed(stream: unknown): boolean {
  return !!stream && !!((stream as any).readableDidRead || (stream as any).readableAborted);
}

export function isErrored(stream: unknown): boolean {
  return (stream as any)?.errored != null;
}

/** null when it isn't a stream. */
export function isDestroyed(stream: unknown): boolean | null {
  return isNodeStream(stream) ? wasDestroyed(stream) : null;
}

/** Ends any kind of stream at once: with an AbortError if it wasn't done yet. */
export function destroy(stream: unknown, err?: Error | null): void {
  destroyStream(stream, err);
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
    this.#other!.on("end", callback);
    this.#other!.push(null);
  }
}

withName("DuplexSide", DuplexSide);

export function duplexPair(options?: object): [Duplex, Duplex] {
  const sides = [new DuplexSide(options), new DuplexSide(options)] as const;
  DuplexSide.connect(...sides);
  return sides as unknown as [Duplex, Duplex];
}

// require('stream') compatibility -- attach all types as static properties
Object.assign(Stream, {
  Stream,
  Readable,
  Writable,
  Duplex,
  Transform,
  PassThrough,
  addAbortSignal,
  compose,
  destroy,
  duplexPair,
  finished,
  getDefaultHighWaterMark,
  isDestroyed,
  isDisturbed,
  isErrored,
  isReadable,
  isWritable,
  pipeline,
  promises,
  setDefaultHighWaterMark,
});

(Readable as any).isDisturbed = isDisturbed;
(Readable as any).isReadable = isReadable;

export default Stream;
