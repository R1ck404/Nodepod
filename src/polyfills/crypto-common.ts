// What the parts of node:crypto share.

import { invalidArgType, invalidArgValue } from "../helpers/argument-errors.js";
import { encodingOf } from "../helpers/buffer-encodings.js";
import { isShared } from "../helpers/byte-encoding.js";
import { withName } from "../helpers/class-names.js";
import { getRegistry } from "../helpers/event-loop.js";
import { Buffer } from "./buffer.js";
import { EventEmitter } from "./events.js";
import { Transform } from "./stream.js";
import { setImmediate } from "./timers.js";

export type Bytes = ArrayBufferView | ArrayBufferLike;
export type BinaryLike = string | Bytes;
export type Callback<T extends unknown[]> = (error: Error | null | undefined, ...results: T) => void;

/** Where an object keeps what does the work. */
export const kHandle = Symbol("kHandle");

/** What does the work. Printing it shows only its name, as in Node: its state can hold a key. */
class Handle<T> {
  readonly #state: T;

  constructor(state: T) {
    this.#state = state;
  }

  get state(): T {
    return this.#state;
  }
}
export type { Handle };

export const handleClass = <T>(name: string): new (state: T) => Handle<T> => withName(name, class extends Handle<T> {});

export const isBuffer = (value: unknown): value is ArrayBufferLike =>
  value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer);

/** The bytes of a view or a buffer, in the same memory. */
export const viewOf = (value: Bytes): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
};

/** Those of text too, in an encoding. */
export function bytesOf(value: unknown, name: string, encoding?: string | null): Uint8Array {
  if (typeof value === "string") {
    return Buffer.from(value, (encoding === "buffer" ? "utf8" : encoding ?? undefined) as BufferEncoding);
  }
  if (!isBuffer(value) && !ArrayBuffer.isView(value)) {
    throw invalidArgType(name, "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", value);
  }
  return viewOf(value);
}

/** A Buffer on the same memory. */
export const toBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.length);

export function encode(bytes: Uint8Array, encoding?: string | null): Buffer | string {
  const buffer = toBuffer(bytes);
  return encoding && encoding !== "buffer" ? buffer.toString(encoding as BufferEncoding) : buffer;
}

// Text for something that takes it right away is encoded in memory that is
// used again, as new memory for each update() costs more than the hashing.
const encoder = new TextEncoder();
const SCRATCH_MAX = 1024 * 1024;
let scratch: Uint8Array | null = null;

function transientUtf8(text: string): Uint8Array {
  const worst = text.length * 3;
  if (worst > SCRATCH_MAX) return encoder.encode(text);
  if (!scratch || scratch.length < worst) scratch = new Uint8Array(Math.max(worst, 64 * 1024));
  return scratch.subarray(0, encoder.encodeInto(text, scratch).written);
}

/**
 * What update() is called with. The bytes are only right until the next call.
 * (An encoding that isn't one is UTF-8 here, as in Node.)
 */
export function updateBytes(data: unknown, encoding?: string | null): Uint8Array {
  if (typeof data === "string") {
    if (encoding == null || encoding === "utf8") return transientUtf8(data);
    const known = encodingOf(encoding);
    if (known?.name === "hex" && data.length % 2 !== 0) {
      throw invalidArgValue("encoding", encoding, `is invalid for data of length ${data.length}`);
    }
    return known && known.name !== "utf8" ? known.encode(data) : transientUtf8(data);
  }
  if (!ArrayBuffer.isView(data)) {
    throw invalidArgType("data", "of type string or an instance of Buffer, TypedArray, or DataView", data);
  }
  const bytes = viewOf(data);
  return isShared(bytes) ? Uint8Array.from(bytes) : bytes;
}

/** An option that is a whole number, if it's there. */
export function integerOption(options: unknown, name: string): number | undefined {
  const value = (options as Record<string, unknown>)[name];
  if (value === undefined || value === (value as number) >> 0) return value as number | undefined;
  throw invalidArgValue(`options.${name}`, value);
}

/** Does the work after what is running now, and calls back. */
export function callLater<T>(work: () => T, callback: (error: Error | null, result?: T) => void): void {
  setImmediate(() => {
    let result: T;
    try {
      result = work();
    } catch (error) {
      callback(error as Error);
      return;
    }
    callback(null, result);
  });
}

/** Calls back when something the browser does is done; until then the process goes on. */
export function callAfter<T>(work: Promise<T>, callback: (error: Error | null, result?: T) => void): void {
  const handle = getRegistry().register("WASMWork");
  const finish = (error: Error | null, result?: T): void => {
    // (out of the promise, so that what the callback throws isn't a rejection)
    setImmediate(() => callback(error, result));
    handle.close();
  };
  work.then((result) => finish(null, result), finish);
}

/* ------------------------------------------------------------------ */
/*  Streams that are mostly not used as one                            */
/* ------------------------------------------------------------------ */

/** A Transform that becomes one when something needs its state. Node's internal/streams/lazy_transform. */
export const LazyTransform = withName("LazyTransform", function (this: any, options?: object) {
  this._options = options;
} as unknown as new (options?: object) => Transform);
Object.setPrototypeOf(LazyTransform.prototype, Transform.prototype);
Object.setPrototypeOf(LazyTransform, Transform);

const started = new WeakSet<object>();

function start(stream: any): void {
  if (started.has(stream)) return;
  started.add(stream);
  (Transform as unknown as Function).call(stream, stream._options);
  stream._writableState.decodeStrings = false;
}

const eventState = Object.keys(new EventEmitter());
for (const name of Object.keys(new Transform())) {
  if (eventState.includes(name)) continue;
  Object.defineProperty(LazyTransform.prototype, name, {
    get(this: any) {
      start(this);
      return Object.hasOwn(this, name) ? this[name] : undefined;
    },
    set(value: unknown) {
      start(this);
      Object.defineProperty(this, name, { value, enumerable: true, configurable: true, writable: true });
    },
    configurable: true,
  });
}

export function inheritsFrom(Class: Function, Base: Function): void {
  Object.setPrototypeOf(Class.prototype, Base.prototype);
  Object.setPrototypeOf(Class, Base);
}
