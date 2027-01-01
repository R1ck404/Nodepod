// The zlib module: Node's lib/zlib.js, on handles that use fast-pako and
// brotli-wasm. There's no Zstandard.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import { ZLIB_CONSTANTS } from "../constants/zlib.js";
import { invalidArgType, nodeError, outOfRange, requireFunction, requireInteger } from "../helpers/argument-errors.js";
import { ensureBrotli } from "../helpers/brotli.js";
import { nameClasses } from "../helpers/class-names.js";
import { getRegistry } from "../helpers/event-loop.js";
import { BrotliHandle, ZlibHandle, type CompressionHandle } from "../helpers/zlib-handle.js";
import { Buffer, kMaxLength } from "./buffer.js";
import { finished, Transform } from "./stream.js";
import { deprecate } from "./util.js";

const {
  Z_NO_FLUSH, Z_BLOCK, Z_PARTIAL_FLUSH, Z_SYNC_FLUSH, Z_FULL_FLUSH, Z_FINISH,
  Z_MIN_CHUNK, Z_MIN_WINDOWBITS, Z_MAX_WINDOWBITS, Z_MIN_LEVEL, Z_MAX_LEVEL, Z_MIN_MEMLEVEL, Z_MAX_MEMLEVEL,
  Z_DEFAULT_CHUNK, Z_DEFAULT_COMPRESSION, Z_DEFAULT_STRATEGY, Z_DEFAULT_WINDOWBITS, Z_DEFAULT_MEMLEVEL, Z_FIXED,
  DEFLATE, DEFLATERAW, INFLATE, INFLATERAW, GZIP, GUNZIP, UNZIP, BROTLI_DECODE, BROTLI_ENCODE,
  BROTLI_OPERATION_PROCESS, BROTLI_OPERATION_FLUSH, BROTLI_OPERATION_FINISH, BROTLI_OPERATION_EMIT_METADATA,
} = ZLIB_CONSTANTS;

export const constants: typeof ZLIB_CONSTANTS = Object.freeze(Object.assign(Object.create(null), ZLIB_CONSTANTS));

// zlib's answers, by name and by number
const codes: Record<string, string | number> = {};
for (const name of [
  "Z_OK", "Z_STREAM_END", "Z_NEED_DICT", "Z_ERRNO", "Z_STREAM_ERROR", "Z_DATA_ERROR", "Z_MEM_ERROR", "Z_BUF_ERROR",
  "Z_VERSION_ERROR",
] as const) {
  codes[name] = ZLIB_CONSTANTS[name];
}
for (const [name, code] of Object.entries(codes)) codes[code] = name;

type Callback = (error?: Error | null) => void;
type Compressible = string | ArrayBufferView | ArrayBufferLike;

export interface ZlibOptions {
  flush?: number;
  finishFlush?: number;
  chunkSize?: number;
  windowBits?: number;
  level?: number;
  memLevel?: number;
  strategy?: number;
  dictionary?: ArrayBufferView | ArrayBufferLike;
  /** Of Brotli, by number. */
  params?: Record<number, number | boolean>;
  /** The functions that do all at once give the stream as well. */
  info?: boolean;
  maxOutputLength?: number;
  rejectGarbageAfterEnd?: boolean;
  [streamOption: string]: unknown;
}

// what the stream needs to know of the write that the handle is doing
interface Handle extends CompressionHandle {
  stream: ZlibStream;
  buffer: Uint8Array | null;
  cb: Callback;
  availOutBefore: number;
  availInBefore: number;
  inOff: number;
  flushFlag: number;
  params(level: number, strategy: number): void;
}

export interface ZlibStream extends Transform {
  /** How much went in so far. */
  bytesWritten: number;
  _handle: Handle | null;
  _writeState: Uint32Array;
  _outBuffer: Buffer;
  _outOffset: number;
  _chunkSize: number;
  _defaultFlushFlag: number;
  _finishFlushFlag: number;
  _defaultFullFlushFlag: number;
  _info?: boolean;
  _maxOutputLength: number;
  _rejectGarbageAfterEnd: boolean;
  _level: number;
  _strategy: number;
  _mode: number;
  [kError]: Error | null;
  close(callback?: Callback): void;
  flush(kind?: number | Callback, callback?: Callback): void;
  params(level: number, strategy: number, callback?: Callback): void;
  reset(): void;
  _processChunk(chunk: Uint8Array, flushFlag: number): Buffer;
  _processChunk(chunk: Uint8Array, flushFlag: number, callback: Callback): void;
}

interface ZlibClass {
  new (options?: ZlibOptions): ZlibStream;
  (options?: ZlibOptions): ZlibStream;
  prototype: ZlibStream;
}

const kFlushFlag = Symbol("kFlushFlag");
const kError = Symbol("kError");

const isArrayBuffer = (value: unknown): value is ArrayBufferLike =>
  /^\[object (?:Shared)?ArrayBuffer\]$/.test(Object.prototype.toString.call(value));

/** The bytes of a view or an ArrayBuffer, or else the value itself. */
function asBytes(value: unknown): unknown {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength);
  return isArrayBuffer(value) ? Buffer.from(value as ArrayBuffer) : value;
}

/** False if there isn't one. */
function requireFinite(value: unknown, name: string): value is number {
  if (value === undefined || Number.isNaN(value)) return false;
  if (typeof value !== "number") throw invalidArgType(name, "of type number", value);
  if (!Number.isFinite(value)) throw outOfRange(name, "a finite number", value);
  return true;
}

function withinRange(value: unknown, name: string, lowest: number, highest: number, otherwise: number): number {
  if (!requireFinite(value, name)) return otherwise;
  if (value < lowest || value > highest) throw outOfRange(name, `>= ${lowest} and <= ${highest}`, value);
  return value;
}

function requireHandle(stream: ZlibStream): Handle {
  if (stream._handle) return stream._handle;
  throw nodeError(Error, "ERR_INTERNAL_ASSERTION", "zlib binding closed");
}

function tooLarge(length: number): Error {
  return nodeError(RangeError, "ERR_BUFFER_TOO_LARGE", `Cannot create a Buffer larger than ${length} bytes`);
}

// ---- All at once ----

// Much faster than in pieces. Null if it has to be done that way, or goes wrong.

function processWhole(handle: CompressionHandle, data: unknown): Buffer | null {
  const bytes = typeof data === "string" ? Buffer.from(data) : asBytes(data);
  const output = bytes instanceof Uint8Array ? handle.whole(bytes) : null;
  return output && (Buffer.from(output.buffer as ArrayBuffer, output.byteOffset, output.length) as Buffer);
}

/** (if nothing is set, it can do without a stream) */
function processWithDefaults(mode: number, data: unknown): Buffer | null {
  return processWhole(createHandle(mode), data);
}

function processWithSettings(stream: ZlibStream, data: unknown): Buffer | null {
  const { _handle: handle, _finishFlushFlag: flag, _maxOutputLength: limit, _info: wantsInfo } = stream;
  const buffer = flag === handle!.finish && limit === kMaxLength && !wantsInfo ? processWhole(handle!, data) : null;
  if (buffer) stream.close();
  return buffer;
}

function zlibBufferSync(stream: ZlibStream, data: unknown): Buffer | { buffer: Buffer; engine: ZlibStream } {
  const whole = processWithSettings(stream, data);
  if (whole) return whole;
  const bytes = typeof data === "string" ? Buffer.from(data) : asBytes(data);
  if (!(bytes instanceof Uint8Array)) {
    throw invalidArgType("buffer", "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer", data);
  }
  const buffer = processChunkSync(stream, bytes, stream._finishFlushFlag);
  return stream._info ? { buffer, engine: stream } : buffer;
}

function callBack(callback: Function, buffer: Buffer): void {
  const request = getRegistry().register("WASMWork");
  queueMicrotask(() => {
    request.close();
    callback(null, buffer);
  });
}

function zlibBuffer(stream: ZlibStream, data: unknown, callback: Function): void {
  const whole = processWithSettings(stream, data);
  if (whole) {
    callBack(callback, whole);
    return;
  }
  const chunks: Buffer[] = [];
  let length = 0;
  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    length += chunk.length;
    if (length <= stream._maxOutputLength) return;
    stream.close();
    stream.removeAllListeners("end");
    callback(tooLarge(stream._maxOutputLength));
  });
  stream.on("error", (error: Error) => {
    stream.removeAllListeners("end");
    callback(error);
  });
  stream.on("end", () => {
    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
    stream.close();
    callback(null, stream._info ? { buffer, engine: stream } : buffer);
  });
  stream.end(asBytes(data));
}

// ---- The streams ----

interface FlushFlags {
  flush: number;
  finishFlush: number;
  fullFlush: number;
  /** The highest there is. */
  last: number;
}

const ZLIB_FLUSH: FlushFlags = { flush: Z_NO_FLUSH, finishFlush: Z_FINISH, fullFlush: Z_FULL_FLUSH, last: Z_BLOCK };
const BROTLI_FLUSH: FlushFlags = {
  flush: BROTLI_OPERATION_PROCESS,
  finishFlush: BROTLI_OPERATION_FINISH,
  fullFlush: BROTLI_OPERATION_FLUSH,
  last: BROTLI_OPERATION_EMIT_METADATA,
};

/** What all of them are built on. */
function ZlibBase(
  this: ZlibStream, options: ZlibOptions | undefined, handle: Handle, { last, ...flags }: FlushFlags,
): void {
  let { flush, finishFlush } = flags;
  let chunkSize: number = Z_DEFAULT_CHUNK;
  let maxOutputLength = kMaxLength;
  let streamOptions = options;
  if (options) {
    if (requireFinite(options.chunkSize, "options.chunkSize")) ({ chunkSize } = options as { chunkSize: number });
    if (chunkSize < Z_MIN_CHUNK) throw outOfRange("options.chunkSize", `>= ${Z_MIN_CHUNK}`, chunkSize);
    flush = withinRange(options.flush, "options.flush", 0, last, flush);
    finishFlush = withinRange(options.finishFlush, "options.finishFlush", 0, last, finishFlush);
    maxOutputLength = withinRange(options.maxOutputLength, "options.maxOutputLength", 1, kMaxLength, kMaxLength);
    if (options.encoding || options.objectMode || options.writableObjectMode) {
      streamOptions = { ...options, encoding: null, objectMode: false, writableObjectMode: false };
    }
  }

  (Transform as unknown as (this: unknown, options: object) => void).call(this, { autoDestroy: true, ...streamOptions });
  this[kError] = null;
  this.bytesWritten = 0;
  this._handle = handle;
  handle.stream = this;
  handle.onerror = zlibOnError.bind(this);
  this._outBuffer = Buffer.allocUnsafe(chunkSize);
  this._outOffset = 0;
  this._chunkSize = chunkSize;
  this._defaultFlushFlag = flush;
  this._finishFlushFlag = finishFlush;
  this._defaultFullFlushFlag = flags.fullFlush;
  this._info = options?.info;
  this._maxOutputLength = maxOutputLength;
  this._rejectGarbageAfterEnd = options?.rejectGarbageAfterEnd === true;
}
Object.setPrototypeOf(ZlibBase.prototype, Transform.prototype);
Object.setPrototypeOf(ZlibBase, Transform);

function zlibOnError(this: ZlibStream, message: string, errno: number, code: string): void {
  const error = Object.assign(new Error(message), { errno, code });
  this.destroy(error);
  this[kError] = error;
}

Object.defineProperty(ZlibBase.prototype, "_closed", {
  configurable: true,
  enumerable: true,
  get(this: ZlibStream) {
    return !this._handle;
  },
});

Object.defineProperty(ZlibBase.prototype, "bytesRead", {
  configurable: true,
  enumerable: true,
  get: deprecate(
    function (this: ZlibStream) {
      return this.bytesWritten;
    },
    "zlib.bytesRead is deprecated and will change its meaning in the future. Use zlib.bytesWritten instead.",
    "DEP0108",
  ),
  set: deprecate(
    function (this: ZlibStream, value: number) {
      this.bytesWritten = value;
    },
    "Setting zlib.bytesRead is deprecated. This feature will be removed in the future.",
    "DEP0108",
  ),
});

ZlibBase.prototype.reset = function (this: ZlibStream): void {
  requireHandle(this).reset();
};

// (called by Transform after the last chunk)
ZlibBase.prototype._flush = function (this: ZlibStream, callback: Callback): void {
  this._transform(Buffer.alloc(0), "" as BufferEncoding, callback);
};

ZlibBase.prototype._final = function (callback: Callback): void {
  callback();
};

// From weak to strong: if there's more than one reason to flush, the strongest counts.
const FLUSH_ORDER = [Z_NO_FLUSH, Z_BLOCK, Z_PARTIAL_FLUSH, Z_SYNC_FLUSH, Z_FULL_FLUSH, Z_FINISH] as number[];

// flush() writes one of these: empty, but with what it has to do
const flushBuffers = FLUSH_ORDER.map((_, flag) => Object.assign(Buffer.from(new ArrayBuffer(0)), { [kFlushFlag]: flag }));

ZlibBase.prototype.flush = function (this: ZlibStream, kind?: number | Callback, callback?: Callback): void {
  if (typeof kind === "function" || (kind === undefined && !callback)) {
    callback = kind;
    kind = this._defaultFullFlushFlag;
  }
  if (this.writableFinished) {
    if (callback) queueMicrotask(callback);
  } else if (this.writableEnded) {
    if (callback) this.once("end", callback);
  } else {
    this.write(flushBuffers[kind as number], "" as BufferEncoding, callback);
  }
};

ZlibBase.prototype.close = function (this: ZlibStream, callback?: Callback): void {
  if (callback) finished(this, callback);
  this.destroy();
};

ZlibBase.prototype._destroy = function (this: ZlibStream, error: Error | null, callback: Callback): void {
  _close(this);
  callback(error);
};

ZlibBase.prototype._transform = function (
  this: ZlibStream, chunk: Uint8Array & { [kFlushFlag]?: number }, _encoding: string, callback: Callback,
): void {
  let flushFlag = chunk[kFlushFlag] ?? this._defaultFlushFlag;
  const isLast = this.writableEnded && this.writableLength === chunk.byteLength;
  if (isLast && FLUSH_ORDER.indexOf(this._finishFlushFlag) >= FLUSH_ORDER.indexOf(flushFlag)) {
    flushFlag = this._finishFlushFlag;
  }
  processChunk(this, chunk, flushFlag, callback);
};

// (not documented, but pngjs and minizlib use it)
ZlibBase.prototype._processChunk = function (
  this: ZlibStream, chunk: Uint8Array, flushFlag: number, callback?: Callback,
): Buffer | void {
  if (typeof callback === "function") processChunk(this, chunk, flushFlag, callback);
  else return processChunkSync(this, chunk, flushFlag);
};

function processChunkSync(self: ZlibStream, chunk: Uint8Array, flushFlag: number): Buffer {
  const handle = self._handle!;
  const state = self._writeState;
  const chunkSize = self._chunkSize;
  const chunks: Buffer[] = [];
  let length = 0;
  let buffer = self._outBuffer;
  let offset = self._outOffset;
  let availableIn = chunk.byteLength;
  let availableOut = chunkSize - offset;
  let isFull: boolean;
  let error: Error | undefined;
  self.on("error", (reason: Error) => {
    error = reason;
  });

  do {
    const taken = chunk.byteLength - availableIn;
    handle.writeSync(flushFlag, chunk, taken, availableIn, buffer, offset, availableOut);
    const failure = error ?? self[kError];
    if (failure) throw failure;
    const filled = availableOut - state[0];
    availableOut = state[0];
    availableIn = state[1];
    if (filled > 0) {
      chunks.push(buffer.slice(offset, offset + filled) as Buffer);
      offset += filled;
      length += filled;
      if (length > self._maxOutputLength) {
        _close(self);
        throw tooLarge(self._maxOutputLength);
      }
    }
    // (there may be more when it was filled to the last byte)
    isFull = availableOut === 0;
    if (isFull || offset >= chunkSize) {
      availableOut = chunkSize;
      offset = 0;
      buffer = Buffer.allocUnsafe(chunkSize);
    }
  } while (isFull);

  self.bytesWritten = chunk.byteLength - availableIn;
  _close(self);
  if (length === 0) return Buffer.alloc(0);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
}

function processChunk(self: ZlibStream, chunk: Uint8Array, flushFlag: number, callback: Callback): void {
  const handle = self._handle;
  if (!handle) {
    queueMicrotask(callback);
    return;
  }
  handle.buffer = chunk;
  handle.cb = callback;
  handle.availOutBefore = self._chunkSize - self._outOffset;
  handle.availInBefore = chunk.byteLength;
  handle.inOff = 0;
  handle.flushFlag = flushFlag;
  handle.write(flushFlag, chunk, 0, handle.availInBefore, self._outBuffer, self._outOffset, handle.availOutBefore);
}

/** The handle calls this when it has done what it could with the chunk. */
function processCallback(this: Handle): void {
  const self = this.stream;
  if (self.destroyed) {
    this.buffer = null;
    this.cb();
    return;
  }

  const [availableOut, availableIn] = self._writeState;
  const taken = this.availInBefore - availableIn;
  self.bytesWritten += taken;
  const filled = this.availOutBefore - availableOut;
  let mustWait = false;
  if (filled > 0) {
    const output = self._outBuffer.slice(self._outOffset, self._outOffset + filled);
    self._outOffset += filled;
    mustWait = !self.push(output);
  }
  // (push() may have called something that did this)
  if (self.destroyed as boolean) {
    this.cb();
    return;
  }

  if (availableOut === 0 || self._outOffset >= self._chunkSize) {
    this.availOutBefore = self._chunkSize;
    self._outOffset = 0;
    self._outBuffer = Buffer.allocUnsafe(self._chunkSize);
  }

  if (availableOut === 0) {
    // there may be more: it was filled to the last byte
    this.inOff += taken;
    this.availInBefore = availableIn;
    const goOn = () => {
      this.write(
        this.flushFlag, this.buffer, this.inOff, this.availInBefore, self._outBuffer, self._outOffset, self._chunkSize,
      );
    };
    if (!mustWait) {
      goOn();
      return;
    }
    const read = self._read;
    self._read = (size) => {
      self._read = read;
      goOn();
      self._read(size);
    };
    return;
  }

  // What is left comes after the end of the stream.
  if (availableIn > 0) {
    if (self._rejectGarbageAfterEnd) {
      const message = "Trailing junk found after the end of the compressed stream";
      const error = nodeError(TypeError, "ERR_TRAILING_JUNK_AFTER_STREAM_END", message);
      self.destroy(error);
      this.cb(error);
      return;
    }
    self.push(null);
  }
  this.buffer = null;
  this.cb();
}

function _close(stream: ZlibStream): void {
  // (there's none any more after an error)
  stream._handle?.close();
  stream._handle = null;
}

/** What those of zlib itself have in common, and not those of Brotli. */
function Zlib(this: ZlibStream, options: ZlibOptions | undefined, mode: number): void {
  let windowBits: number = Z_DEFAULT_WINDOWBITS;
  let level: number = Z_DEFAULT_COMPRESSION;
  let memLevel: number = Z_DEFAULT_MEMLEVEL;
  let strategy: number = Z_DEFAULT_STRATEGY;
  let dictionary: unknown;
  if (options) {
    // (0: the stream that is decompressed says it)
    const readsSize = mode === INFLATE || mode === GUNZIP || mode === UNZIP;
    if (readsSize && (options.windowBits == null || options.windowBits === 0)) {
      windowBits = 0;
    } else {
      const lowest = Z_MIN_WINDOWBITS + (mode === GZIP ? 1 : 0);
      windowBits = withinRange(options.windowBits, "options.windowBits", lowest, Z_MAX_WINDOWBITS, windowBits);
    }
    level = withinRange(options.level, "options.level", Z_MIN_LEVEL, Z_MAX_LEVEL, level);
    memLevel = withinRange(options.memLevel, "options.memLevel", Z_MIN_MEMLEVEL, Z_MAX_MEMLEVEL, memLevel);
    strategy = withinRange(options.strategy, "options.strategy", Z_DEFAULT_STRATEGY, Z_FIXED, strategy);
    dictionary = options.dictionary === undefined ? undefined : asBytes(options.dictionary);
    if (dictionary !== undefined && !ArrayBuffer.isView(dictionary)) {
      throw invalidArgType("options.dictionary", "an instance of Buffer, TypedArray, DataView, or ArrayBuffer", dictionary);
    }
  }

  const handle = new ZlibHandle(mode) as unknown as Handle & ZlibHandle;
  this._writeState = new Uint32Array(2);
  handle.init(windowBits, level, memLevel, strategy, this._writeState, processCallback, dictionary as ArrayBufferView);
  ZlibBase.call(this, options, handle, ZLIB_FLUSH);
  this._level = level;
  this._strategy = strategy;
  this._mode = mode;
}
Object.setPrototypeOf(Zlib.prototype, ZlibBase.prototype);
Object.setPrototypeOf(Zlib, ZlibBase);

Zlib.prototype.params = function (this: ZlibStream, level: number, strategy: number, callback?: Callback): void {
  withinRange(level, "level", Z_MIN_LEVEL, Z_MAX_LEVEL, level);
  withinRange(strategy, "strategy", Z_DEFAULT_STRATEGY, Z_FIXED, strategy);
  if (this._level === level && this._strategy === strategy) {
    if (callback) queueMicrotask(callback);
    return;
  }
  this.flush(Z_SYNC_FLUSH, () => {
    requireHandle(this).params(level, strategy);
    if (this.destroyed) return;
    this._level = level;
    this._strategy = strategy;
    callback?.();
  });
};

/** One that programs can call without `new`, and on their own objects. */
function streamClass(name: string, mode: number, Base: Function): ZlibClass {
  const Class = function (this: unknown, options?: ZlibOptions): ZlibStream | void {
    // (zlib has no such window for raw data)
    if (mode === DEFLATERAW && options?.windowBits === 8) options.windowBits = 9;
    if (!(this instanceof Class)) return new (Class as unknown as ZlibClass)(options);
    Base.call(this, options, mode);
  };
  Object.setPrototypeOf(Class.prototype, Base.prototype);
  Object.setPrototypeOf(Class, Base);
  Object.defineProperty(Class, "name", { value: name, configurable: true });
  return Class as unknown as ZlibClass;
}

const LAST_BROTLI_PARAM = Math.max(
  ...Object.entries(ZLIB_CONSTANTS).map(([name, value]) => (name.startsWith("BROTLI_PARAM_") ? value : 0)),
);

const NO_STATE = new Uint32Array(2);
const NO_BROTLI_PARAMS = new Uint32Array(LAST_BROTLI_PARAM + 1).fill(-1);

/** With nothing set. */
function createHandle(mode: number): CompressionHandle {
  const callback = () => {};
  if (mode === BROTLI_ENCODE || mode === BROTLI_DECODE) {
    const handle = new BrotliHandle(mode);
    handle.init(NO_BROTLI_PARAMS, NO_STATE, callback);
    return handle;
  }
  const handle = new ZlibHandle(mode);
  handle.init(Z_DEFAULT_WINDOWBITS, Z_DEFAULT_COMPRESSION, Z_DEFAULT_MEMLEVEL, Z_DEFAULT_STRATEGY, NO_STATE, callback);
  return handle;
}

export const Deflate = streamClass("Deflate", DEFLATE, Zlib);
export const Inflate = streamClass("Inflate", INFLATE, Zlib);
export const Gzip = streamClass("Gzip", GZIP, Zlib);
export const Gunzip = streamClass("Gunzip", GUNZIP, Zlib);
export const DeflateRaw = streamClass("DeflateRaw", DEFLATERAW, Zlib);
export const InflateRaw = streamClass("InflateRaw", INFLATERAW, Zlib);
export const Unzip = streamClass("Unzip", UNZIP, Zlib);

function Brotli(this: ZlibStream, options: ZlibOptions | undefined, mode: number): void {
  const params = new Uint32Array(LAST_BROTLI_PARAM + 1).fill(-1);
  for (const [name, value] of Object.entries(options?.params ?? {})) {
    const key = Number(name);
    if (!(key >= 0 && key <= LAST_BROTLI_PARAM) || (params[key] | 0) !== -1) {
      throw nodeError(RangeError, "ERR_BROTLI_INVALID_PARAM", `${name} is not a valid Brotli parameter`);
    }
    if (typeof value !== "number" && typeof value !== "boolean") {
      throw invalidArgType("options.params[key]", "of type number", value);
    }
    params[key] = Number(value);
  }
  const handle = new BrotliHandle(mode) as unknown as Handle & BrotliHandle;
  this._writeState = new Uint32Array(2);
  handle.init(params, this._writeState, processCallback);
  ZlibBase.call(this, options, handle, BROTLI_FLUSH);
}
Object.setPrototypeOf(Brotli.prototype, Zlib.prototype);
Object.setPrototypeOf(Brotli, Zlib);

export const BrotliCompress = streamClass("BrotliCompress", BROTLI_ENCODE, Brotli);
export const BrotliDecompress = streamClass("BrotliDecompress", BROTLI_DECODE, Brotli);

// ---- The functions ----

type Result = (error: Error | null, result: Buffer) => void;

interface AtOnce {
  (data: Compressible, callback: Result): void;
  (data: Compressible, options: ZlibOptions | undefined, callback: Result): void;
}

type Functions = [
  create: (options?: ZlibOptions) => ZlibStream,
  atOnce: AtOnce,
  sync: (data: Compressible, options?: ZlibOptions) => Buffer,
  promised: (data: Compressible, options?: ZlibOptions) => Promise<Buffer>,
];

function functionsOf(Class: ZlibClass, mode: number): Functions {
  const atOnce = function asyncBufferWrapper(data: unknown, options: unknown, callback?: unknown): void {
    if (typeof options === "function") {
      callback = options;
      options = undefined;
    }
    requireFunction(callback, "callback");
    const whole = options === undefined ? processWithDefaults(mode, data) : null;
    if (whole) callBack(callback, whole);
    else zlibBuffer(new Class(options as ZlibOptions), data, callback);
  };
  return [
    function (options) {
      return new Class(options);
    },
    atOnce as AtOnce,
    function syncBufferWrapper(data, options) {
      const whole = options === undefined ? processWithDefaults(mode, data) : null;
      return whole ?? (zlibBufferSync(new Class(options), data) as Buffer);
    },
    (data, options) =>
      new Promise((resolve, reject) => {
        atOnce(data, options, (error: Error | null, result: Buffer) => (error ? reject(error) : resolve(result)));
      }),
  ];
}

export const [createDeflate, deflate, deflateSync, deflatePromise] = functionsOf(Deflate, DEFLATE);
export const [createInflate, inflate, inflateSync, inflatePromise] = functionsOf(Inflate, INFLATE);
export const [createGzip, gzip, gzipSync, gzipPromise] = functionsOf(Gzip, GZIP);
export const [createGunzip, gunzip, gunzipSync, gunzipPromise] = functionsOf(Gunzip, GUNZIP);
export const [createDeflateRaw, deflateRaw, deflateRawSync, deflateRawPromise] = functionsOf(DeflateRaw, DEFLATERAW);
export const [createInflateRaw, inflateRaw, inflateRawSync, inflateRawPromise] = functionsOf(InflateRaw, INFLATERAW);
export const [createUnzip, unzip, unzipSync, unzipPromise] = functionsOf(Unzip, UNZIP);
export const [createBrotliCompress, brotliCompress, brotliCompressSync, brotliCompressPromise] = functionsOf(BrotliCompress, BROTLI_ENCODE);
export const [createBrotliDecompress, brotliDecompress, brotliDecompressSync, brotliDecompressPromise] = functionsOf(BrotliDecompress, BROTLI_DECODE);

/** (not in Node) */
export const promises = {
  deflate: deflatePromise,
  inflate: inflatePromise,
  gzip: gzipPromise,
  gunzip: gunzipPromise,
  deflateRaw: deflateRawPromise,
  inflateRaw: inflateRawPromise,
  unzip: unzipPromise,
  brotliCompress: brotliCompressPromise,
  brotliDecompress: brotliDecompressPromise,
};

// undici takes createZstdDecompress from here when it loads: without it,
// require("undici") fails even where nothing uses Zstandard. The functions
// that do all at once aren't here, since packages look whether they exist.
function withoutZstd(name: string): () => never {
  return () => {
    const message = `zlib.${name}() is not supported in Nodepod`;
    throw Object.assign(new Error(message), { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" });
  };
}
export const createZstdCompress = withoutZstd("createZstdCompress");
export const createZstdDecompress = withoutZstd("createZstdDecompress");

let crcTable: Uint32Array | null = null;

/** The checksum of gzip, going on from that of what came before. */
export function crc32(data: string | ArrayBufferView, value = 0): number {
  if (typeof data !== "string" && !ArrayBuffer.isView(data)) {
    throw invalidArgType("data", "of type string or an instance of Buffer, TypedArray, or DataView", data);
  }
  requireInteger(value, "value", 0, 0xffffffff);
  crcTable ??= Uint32Array.from({ length: 256 }, (_, byte) => {
    let crc = byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    return crc;
  });
  const bytes = (typeof data === "string" ? Buffer.from(data) : asBytes(data)) as Uint8Array;
  let crc = ~value;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/**
 * Loads Brotli, which brotliCompressSync() needs: false if that didn't work.
 * (It's a download of 700 KB, so it isn't done before a program uses zlib.)
 */
export async function preloadBrotli(): Promise<boolean> {
  return (await ensureBrotli()) !== null;
}

const zlib = {
  crc32,
  Deflate,
  Inflate,
  Gzip,
  Gunzip,
  DeflateRaw,
  InflateRaw,
  Unzip,
  BrotliCompress,
  BrotliDecompress,
  deflate,
  deflateSync,
  gzip,
  gzipSync,
  deflateRaw,
  deflateRawSync,
  unzip,
  unzipSync,
  inflate,
  inflateSync,
  gunzip,
  gunzipSync,
  inflateRaw,
  inflateRawSync,
  brotliCompress,
  brotliCompressSync,
  brotliDecompress,
  brotliDecompressSync,
  createDeflate,
  createInflate,
  createDeflateRaw,
  createInflateRaw,
  createGzip,
  createGunzip,
  createUnzip,
  createBrotliCompress,
  createBrotliDecompress,
  createZstdCompress,
  createZstdDecompress,
  promises,
};
nameClasses(zlib);

Object.defineProperties(zlib, {
  constants: { value: constants, enumerable: true },
  codes: { value: Object.freeze(codes), enumerable: true },
});
for (const [name, value] of Object.entries(ZLIB_CONSTANTS)) {
  if (!name.startsWith("BROTLI")) Object.defineProperty(zlib, name, { value });
}

export default zlib as typeof zlib & { constants: typeof ZLIB_CONSTANTS };
