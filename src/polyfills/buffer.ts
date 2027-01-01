// Buffer, and what else node:buffer has. A Buffer is a Uint8Array with more
// methods. Ported from Node.js (see THIRD-PARTY-NOTICES.md), but without its
// pool: each Buffer has memory of its own.

import {
  invalidArgType,
  invalidArgValue,
  nodeError,
  outOfRange,
  requireInteger,
  requireNumber,
  requireString,
} from "../helpers/argument-errors.js";
import { encodingOf, utf16le, utf8, type Encoding } from "../helpers/buffer-encodings.js";
import { numberMethods } from "../helpers/buffer-numbers.js";
import { bytesToHex } from "../helpers/byte-encoding.js";
import { withName } from "../helpers/class-names.js";
import { isA, typedArrayName } from "../helpers/value-kinds.js";
import { format, inspect } from "./inspect.js";

type Bytes = Uint8Array;

export const kMaxLength = Number.MAX_SAFE_INTEGER;
export const kStringMaxLength = 536870888;

// The class of every Buffer there is. Buffer itself is a plain function, as in
// Node: old packages call it without `new`, and write `new Buffer.alloc(0)`.
class FastBuffer extends Uint8Array {}

const TypedArray = Object.getPrototypeOf(Uint8Array);
const { fill: fillBytes, indexOf: indexOfByte, lastIndexOf: lastIndexOfByte, set: setBytes, slice: sliceItems } = TypedArray.prototype;
const ONE_OR_THE_OTHER = "an instance of Buffer or Uint8Array";

const isUint8Array = (value: unknown): value is Bytes => value instanceof FastBuffer || typedArrayName(value) === "Uint8Array";
const isAnyArrayBuffer = (value: unknown): value is ArrayBuffer =>
  typeof value === "object" &&
  value !== null &&
  !ArrayBuffer.isView(value) &&
  (isA("ArrayBuffer", value, value instanceof ArrayBuffer ? "ArrayBuffer" : undefined) || isA("SharedArrayBuffer", value));

const outOfBounds = (name?: string) =>
  nodeError(RangeError, "ERR_BUFFER_OUT_OF_BOUNDS", name ? `"${name}" is outside of buffer bounds` : "Attempt to access memory outside buffer bounds");

const requireOffset = (value: unknown, name: string, max = kMaxLength): void => requireInteger(value, name, 0, max);
const requireSize = (value: unknown): void => requireNumber(value, "size", 0, kMaxLength);

function requireEncoding(name: unknown): Encoding {
  const encoding = encodingOf(name);
  if (!encoding) throw nodeError(TypeError, "ERR_UNKNOWN_ENCODING", format("Unknown encoding: %s", name));
  return encoding;
}

/* ---------- making one ---------- */

function BufferFunction(this: unknown, source: any, encodingOrOffset?: any, length?: number): any {
  if (typeof source !== "number") return from(source, encodingOrOffset, length);
  if (typeof encodingOrOffset === "string") throw invalidArgType("string", "of type string", source);
  return alloc(source);
}

/** A Buffer of the same memory. */
const viewOf = (bytes: Uint8Array<ArrayBuffer>): FastBuffer => new FastBuffer(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function fromString(text: string, encoding: unknown): FastBuffer {
  // (the common case first)
  if (!encoding || encoding === "utf8" || typeof encoding !== "string") return viewOf(utf8.encode(text));
  return viewOf(requireEncoding(encoding).encode(text));
}

function fromArrayBuffer(source: ArrayBuffer, offset: any, length: any): FastBuffer {
  offset = offset === undefined ? 0 : +offset || 0;
  const most = source.byteLength - offset;
  if (most < 0) throw outOfBounds("offset");
  if (length !== undefined) {
    length = +length;
    if (!(length > 0)) length = 0;
    else if (length > most) throw outOfBounds("length");
  }
  return new FastBuffer(source, offset, length);
}

const fromArrayLike = (items: ArrayLike<number>): FastBuffer => (items.length <= 0 ? new FastBuffer(0) : new FastBuffer(items));

function fromObject(source: any): FastBuffer | undefined {
  if (source.length !== undefined || isAnyArrayBuffer(source.buffer)) {
    return typeof source.length === "number" ? fromArrayLike(source) : new FastBuffer(0);
  }
  // (what toJSON() made of one)
  return source.type === "Buffer" && Array.isArray(source.data) ? fromArrayLike(source.data) : undefined;
}

const from = function from(source: any, encodingOrOffset?: any, length?: number): FastBuffer {
  if (typeof source === "string") return fromString(source, encodingOrOffset);
  if (typeof source === "object" && source !== null) {
    if (source instanceof FastBuffer || Array.isArray(source)) return fromArrayLike(source as ArrayLike<number>);
    if (isAnyArrayBuffer(source)) return fromArrayBuffer(source, encodingOrOffset, length);
    const value = source.valueOf?.();
    if (value != null && value !== source && (typeof value === "string" || typeof value === "object")) {
      return from(value, encodingOrOffset, length);
    }
    const buffer = fromObject(source);
    if (buffer) return buffer;
    if (typeof source[Symbol.toPrimitive] === "function") {
      const primitive = source[Symbol.toPrimitive]("string");
      if (typeof primitive === "string") return fromString(primitive, encodingOrOffset);
    }
  }
  throw invalidArgType(
    "first argument",
    "of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object",
    source,
  );
};

const alloc = function alloc(size: number, value?: unknown, encoding?: string): FastBuffer {
  requireSize(size);
  const buffer = new FastBuffer(size);
  return value !== undefined && value !== 0 && size > 0 ? fillBuffer(buffer, value, 0, buffer.length, encoding) : buffer;
};

// (the memory of a browser is always empty)
const allocate = (size: number): FastBuffer => {
  requireSize(size);
  return new FastBuffer(size);
};

function copyBytesFrom(view: any, offset?: number, length?: number): FastBuffer {
  if (typedArrayName(view) === undefined) throw invalidArgType("view", "an instance of TypedArray", view);
  if (offset !== undefined) requireInteger(offset, "offset", 0);
  if (length !== undefined) requireInteger(length, "length", 0);
  const start = offset ?? 0;
  if (start >= view.length) return new FastBuffer(0);
  const items = sliceItems.call(view, start, length === undefined ? view.length : start + length);
  return new FastBuffer(items.buffer, items.byteOffset, items.byteLength);
}

function concat(list: readonly Bytes[], length?: number): FastBuffer {
  if (!Array.isArray(list)) throw invalidArgType("list", "an instance of Array", list);
  if (list.length === 0) return new FastBuffer(0);
  if (length !== undefined) requireOffset(length, "length");
  else {
    length = 0;
    for (let i = 0; i < list.length; i++) length += list[i].length || 0;
  }
  const buffer = new FastBuffer(length);
  let at = 0;
  for (let i = 0; i < list.length; i++) {
    const bytes = list[i];
    if (!isUint8Array(bytes)) throw invalidArgType(`list[${i}]`, ONE_OR_THE_OTHER, bytes);
    if (at === length) continue;
    setBytes.call(buffer, bytes.length > length - at ? viewBytes(bytes, 0, length - at) : bytes, at);
    at = Math.min(at + bytes.length, length);
  }
  return buffer;
}

/* ---------- comparing and searching ---------- */

const viewBytes = (view: ArrayBufferView, start: number, end: number): Bytes =>
  new Uint8Array(view.buffer, view.byteOffset + start, end - start);

/** -1, 0 or 1 */
function compareBytes(a: Bytes, b: Bytes): number {
  const count = Math.min(a.length, b.length);
  for (let i = 0; i < count; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

function compare(a: Bytes, b: Bytes): number {
  if (!isUint8Array(a)) throw invalidArgType("buf1", ONE_OR_THE_OTHER, a);
  if (!isUint8Array(b)) throw invalidArgType("buf2", ONE_OR_THE_OTHER, b);
  return a === b ? 0 : compareBytes(a, b);
}

/** Where to start: -1 when nothing can be found from there. */
function startOf(offset: number, length: number, needed: number, isForward: boolean): number {
  if (offset < 0) {
    if (offset + length >= 0) return offset + length;
    return isForward || needed === 0 ? 0 : -1;
  }
  if (offset + needed <= length) return offset;
  if (needed === 0) return length;
  return isForward ? -1 : length - 1;
}

function search(bytes: Bytes, needle: Bytes, offset: number, isForward: boolean, step: 1 | 2): number {
  const length = step === 2 ? bytes.length & ~1 : bytes.length;
  let at = startOf(offset, length, needle.length, isForward);
  if (needle.length === 0 || at === -1) return at;
  const last = length - needle.length;
  if (needle.length < step || last < 0) return -1;
  if (!isForward) at = Math.min(at, last);
  if (step === 2) at += isForward ? at % 2 : -(at % 2);
  const first = needle[0];
  for (const by = isForward ? step : -step; at >= 0 && at <= last; at += by) {
    if (bytes[at] !== first) continue;
    let same = 1;
    while (same < needle.length && bytes[at + same] === needle[same]) same++;
    if (same === needle.length) return at;
  }
  return -1;
}

function findIn(bytes: Bytes, value: unknown, offset: any, encoding: unknown, isForward: boolean): number {
  if (typeof offset === "string") {
    encoding = offset;
    offset = undefined;
  }
  offset = Math.trunc(+offset);
  if (Number.isNaN(offset)) offset = isForward ? 0 : bytes.length;

  if (typeof value === "number") {
    const at = startOf(offset, bytes.length, 1, isForward);
    return at === -1 || bytes.length === 0 ? -1 : (isForward ? indexOfByte : lastIndexOfByte).call(bytes, value & 0xff, at);
  }
  if (typeof value === "string") {
    const known = encoding === undefined ? utf8 : requireEncoding(encoding);
    return search(bytes, known.encode(value), offset, isForward, known === utf16le ? 2 : 1);
  }
  if (isUint8Array(value)) {
    return search(bytes, value, offset, isForward, encoding !== undefined && encodingOf(encoding) === utf16le ? 2 : 1);
  }
  throw invalidArgType("value", "one of type number or string or an instance of Buffer or Uint8Array", value);
}

/* ---------- filling and copying ---------- */

function fillBuffer(buffer: FastBuffer, value: any, offset?: any, end?: any, encoding?: any): FastBuffer {
  let pattern: Bytes | undefined;
  if (typeof value === "string") {
    if (offset === undefined || typeof offset === "string") {
      encoding = offset;
      offset = 0;
      end = buffer.length;
    } else if (typeof end === "string") {
      encoding = end;
      end = buffer.length;
    }
    if (encoding !== undefined && encoding !== null && encoding !== "") requireString(encoding, "encoding");
    const known = encoding ? requireEncoding(encoding) : utf8;
    if (value === "") value = 0;
    else pattern = known.encode(value);
  } else if (ArrayBuffer.isView(value)) {
    pattern = viewBytes(value, 0, value.byteLength);
  }

  if (offset === undefined) {
    offset = 0;
    end = buffer.length;
  } else {
    requireOffset(offset, "offset");
    if (end === undefined) end = buffer.length;
    else requireOffset(end, "end", buffer.length);
    if (offset >= end) return buffer;
  }

  if (!pattern) {
    fillBytes.call(buffer, (typeof value === "number" ? value : value >>> 0) & 0xff, offset, end);
  } else if (pattern.length > 0) {
    setBytes.call(buffer, pattern.subarray(0, end - offset), offset);
    // (each time twice as much)
    for (let done = pattern.length; offset + done < end; done *= 2) {
      buffer.copyWithin(offset + done, offset, Math.min(offset + done, end - done));
    }
  } else if (end > offset) {
    throw invalidArgValue("value", value);
  }
  return buffer;
}

/** A whole number, or 0 for what isn't a number. */
const toInteger = (value: unknown): number => {
  if (Number.isInteger(value)) return value as number;
  const number = Math.floor(+(value as number));
  return Number.isSafeInteger(number) ? number : 0;
};

/* ---------- the methods ---------- */

const ENCODED = { ascii: "ascii", base64: "base64", base64url: "base64url", latin1: "latin1", hex: "hex", ucs2: "utf16le", utf8: "utf8" };
const INSPECT = Symbol.for("nodejs.util.inspect.custom");
let inspectMaxBytes = 50;

const methods: Record<PropertyKey, (...args: any[]) => unknown> & ThisType<FastBuffer> = {
  copy(target: any, targetStart?: unknown, sourceStart?: unknown, sourceEnd?: unknown): number {
    if (!ArrayBuffer.isView(this)) throw invalidArgType("source", ONE_OR_THE_OTHER, this);
    if (!ArrayBuffer.isView(target)) throw invalidArgType("target", ONE_OR_THE_OTHER, target);
    const { byteLength } = this as Bytes;
    const to = targetStart === undefined ? 0 : toInteger(targetStart);
    if (to < 0) throw outOfRange("targetStart", ">= 0", to);
    const start = sourceStart === undefined ? 0 : toInteger(sourceStart);
    if (start < 0 || start > byteLength) throw outOfRange("sourceStart", `>= 0 && <= ${byteLength}`, start);
    const end = sourceEnd === undefined ? byteLength : toInteger(sourceEnd);
    if (end < 0) throw outOfRange("sourceEnd", ">= 0", end);
    const count = Math.min(end, byteLength, start + target.byteLength - to) - start;
    if (count <= 0) return 0;
    setBytes.call(isUint8Array(target) ? target : viewBytes(target, 0, target.byteLength), viewBytes(this, start, start + count), to);
    return count;
  },

  toString(encoding?: unknown, start?: any, end?: any): string {
    if (arguments.length === 0) return utf8.decode(this);
    const { length } = this;
    if (start === undefined && end === undefined) start = 0;
    else if (start <= 0) start = 0;
    else if (start >= length) return "";
    else start = Math.trunc(start) || 0;
    end = end === undefined || end > length ? length : Math.trunc(end) || 0;
    if (end <= start) return "";
    const known = encoding === undefined || encoding === "utf8" ? utf8 : requireEncoding(encoding);
    return known.decode(start === 0 && end === length ? this : viewBytes(this, start, end));
  },

  equals(other: unknown): boolean {
    if (!isUint8Array(other)) throw invalidArgType("otherBuffer", ONE_OR_THE_OTHER, other);
    return this === other || (this.length === other.length && compareBytes(this, other) === 0);
  },

  compare(target: unknown, targetStart?: any, targetEnd?: any, sourceStart?: any, sourceEnd?: any): number {
    if (!isUint8Array(target)) throw invalidArgType("target", ONE_OR_THE_OTHER, target);
    if (arguments.length === 1) return compareBytes(this, target);
    if (targetStart === undefined) targetStart = 0;
    else requireOffset(targetStart, "targetStart");
    if (targetEnd === undefined) targetEnd = target.length;
    else requireOffset(targetEnd, "targetEnd", target.length);
    if (sourceStart === undefined) sourceStart = 0;
    else requireOffset(sourceStart, "sourceStart");
    if (sourceEnd === undefined) sourceEnd = this.length;
    else requireOffset(sourceEnd, "sourceEnd", this.length);
    if (sourceStart >= sourceEnd) return targetStart >= targetEnd ? 0 : -1;
    if (targetStart >= targetEnd) return 1;
    return compareBytes(viewBytes(this, sourceStart, sourceEnd), viewBytes(target, targetStart, targetEnd));
  },

  indexOf(value: unknown, offset?: unknown, encoding?: unknown): number {
    return findIn(this, value, offset, encoding, true);
  },
  lastIndexOf(value: unknown, offset?: unknown, encoding?: unknown): number {
    return findIn(this, value, offset, encoding, false);
  },
  includes(value: any, offset?: any, encoding?: any): boolean {
    return (this as unknown as Buffer).indexOf(value, offset, encoding) !== -1;
  },

  fill(value: unknown, offset?: unknown, end?: unknown, encoding?: unknown): FastBuffer {
    return fillBuffer(this, value, offset, end, encoding);
  },

  write(text: string, offset?: any, length?: any, encoding?: any): number {
    if (offset === undefined) {
      offset = 0;
      length = this.length;
      encoding = undefined;
    } else if (length === undefined && typeof offset === "string") {
      encoding = offset;
      offset = 0;
      length = this.length;
    } else {
      requireOffset(offset, "offset", this.length);
      if (typeof length === "string") {
        encoding = length;
        length = undefined;
      } else if (length !== undefined) {
        requireOffset(length, "length", this.length);
      }
      length = Math.min(length ?? this.length, this.length - offset);
    }
    const known = encoding ? requireEncoding(encoding) : utf8;
    requireText(text);
    return known.write(this, text, offset, length);
  },

  toJSON(): { type: "Buffer"; data: number[] } {
    return { type: "Buffer", data: Array.from(this) };
  },

  subarray(start?: any, end?: any): FastBuffer {
    // (made by itself: what a browser does for a subclass is slow, and Rollup
    // and Vite do this all the time)
    const { length } = this;
    start = start === undefined ? 0 : adjust(start, length);
    end = end === undefined ? length : adjust(end, length);
    return new FastBuffer(this.buffer as ArrayBuffer, this.byteOffset + start, end > start ? end - start : 0);
  },
  slice(start?: any, end?: any): unknown {
    return this.subarray(start, end);
  },

  swap16(): FastBuffer {
    return swap(this, 2);
  },
  swap32(): FastBuffer {
    return swap(this, 4);
  },
  swap64(): FastBuffer {
    return swap(this, 8);
  },

  [INSPECT](_depth: unknown, options?: any): string {
    const more = this.length - inspectMaxBytes;
    const shown = bytesToHex(viewBytes(this, 0, Math.min(this.length, inspectMaxBytes))).replace(/..(?!$)/g, "$& ");
    let text = more > 0 ? `${shown} ... ${more} more byte${more > 1 ? "s" : ""}` : shown;
    if (options) {
      // (and what a program added to it)
      const own = (options.showHidden ? Reflect.ownKeys(this) : Object.keys(this).concat(Object.getOwnPropertySymbols(this) as never[]))
        .filter((key) => typeof key === "symbol" || !(Number(key) < this.length));
      if (own.length > 0) {
        const extra = Object.create(null);
        for (const key of own) extra[key] = (this as any)[key];
        const all = inspect(extra, { ...options, breakLength: Infinity, compact: true });
        text += `${this.length > 0 ? ", " : ""}${all.slice("[Object: null prototype] { ".length, -2)}`;
      }
    }
    const name = (this.constructor as Function | undefined)?.name;
    return `<${typeof name === "string" ? name : "Buffer"} ${text}>`;
  },
};

function requireText(text: unknown): asserts text is string {
  if (typeof text !== "string") throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", "argument must be a string");
}

/** An index as slice() takes it: from the end when it is negative. */
function adjust(offset: any, length: number): number {
  offset = Math.trunc(offset) || 0;
  return offset < 0 ? Math.max(offset + length, 0) : Math.min(offset, length);
}

function swap(buffer: FastBuffer, size: number): FastBuffer {
  if (buffer.length % size !== 0) {
    throw nodeError(RangeError, "ERR_INVALID_BUFFER_SIZE", `Buffer size must be a multiple of ${size * 8}-bits`);
  }
  for (let i = 0; i < buffer.length; i += size) {
    for (let low = i, high = i + size - 1; low < high; low++, high--) {
      const byte = buffer[low];
      buffer[low] = buffer[high];
      buffer[high] = byte;
    }
  }
  return buffer;
}

// Node's own way in, which packages that parse a lot (busboy, mysql2) use.
for (const [name, encoding] of Object.entries(ENCODED)) {
  const known = encodingOf(encoding)!;
  methods[`${name}Slice`] = function (this: FastBuffer, start: number = 0, end: number = this.length) {
    if (end > this.length || start > this.length || start < 0) throw nodeError(RangeError, "ERR_OUT_OF_RANGE", "Index out of range");
    return end <= start ? "" : known.decode(viewBytes(this, start, end));
  };
  methods[`${name}Write`] = function (this: FastBuffer, text: string, offset: number = 0, length: number = this.length) {
    requireText(text);
    if (offset < 0 || offset > this.length) throw outOfBounds("offset");
    if (length < 0) throw outOfBounds("length");
    return known.write(this, text, offset, length);
  };
}
methods.toLocaleString = methods.toString;
methods.inspect = methods[INSPECT as unknown as string];

/* ---------- putting it together ---------- */

const prototype = FastBuffer.prototype as any;
Object.defineProperty(prototype, "constructor", { value: BufferFunction, writable: true, configurable: true, enumerable: true });
Object.assign(prototype, methods, numberMethods);
for (const [name, property] of [["parent", "buffer"], ["offset", "byteOffset"]] as const) {
  Object.defineProperty(prototype, name, {
    enumerable: true,
    get(this: unknown) {
      return this instanceof FastBuffer ? this[property] : undefined;
    },
  });
}
for (const name of Object.keys(methods)) {
  if (name !== "toLocaleString" && name !== "inspect") withName(name, methods[name]);
}

BufferFunction.prototype = prototype;
Object.setPrototypeOf(BufferFunction, Uint8Array);
Object.defineProperty(BufferFunction, Symbol.species, { get: () => FastBuffer, configurable: true });

// (enumerable, as in Node: safer-buffer and others copy them with a loop)
const statics = {
  poolSize: 8 * 1024,
  from,
  copyBytesFrom,
  of: (...items: number[]): FastBuffer => new FastBuffer(items),
  alloc,
  // (functions that can be called with `new`, which an arrow function can't)
  allocUnsafe: function (size: number) {
    return allocate(size);
  },
  allocUnsafeSlow: function (size: number) {
    return allocate(size);
  },
  isBuffer: function (value: unknown): value is Buffer {
    return value instanceof FastBuffer;
  },
  compare,
  isEncoding: function (name: unknown): boolean {
    return typeof name === "string" && encodingOf(name) !== undefined;
  },
  concat,
  byteLength: function (value: unknown, encoding?: unknown): number {
    if (typeof value === "string") {
      const known = !encoding || encoding === "utf8" ? utf8 : (encodingOf(encoding) ?? utf8);
      return value === "" ? 0 : known.byteLength(value);
    }
    if (ArrayBuffer.isView(value) || isAnyArrayBuffer(value)) return value.byteLength;
    throw invalidArgType("string", "of type string or an instance of Buffer or ArrayBuffer", value);
  },
};
for (const [name, value] of Object.entries(statics)) {
  if (typeof value === "function") withName(name, value);
}

export const Buffer = withName("Buffer", Object.assign(BufferFunction, statics)) as unknown as BufferConstructor;

// Install on globalThis if missing
if (typeof globalThis.Buffer === "undefined") {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).Buffer = Buffer;
}

export const SlowBuffer = withName("SlowBuffer", function (size: number): FastBuffer {
  return allocate(size);
});
Object.setPrototypeOf(SlowBuffer.prototype, Uint8Array.prototype);
Object.setPrototypeOf(SlowBuffer, Uint8Array);

/* ---------- the rest of the module ---------- */

// These are also exposed by node:buffer. Keep the host constructors so blobs
// retain their native stream/structured-clone behavior across runtime workers.
export const Blob = globalThis.Blob;
export const File = globalThis.File;

/** The bytes of a typed array or an ArrayBuffer: of what is in it, not of its numbers. */
function bytesToCheck(input: any): Bytes {
  if (typedArrayName(input) !== undefined) {
    // (an empty one can be detached)
    return input.byteLength === 0 ? new Uint8Array(0) : viewBytes(input, 0, input.byteLength);
  }
  if (!isAnyArrayBuffer(input)) throw invalidArgType("input", "an instance of ArrayBuffer, Buffer, or TypedArray", input);
  try {
    return new Uint8Array(input);
  } catch {
    throw nodeError(Error, "ERR_INVALID_STATE", "Invalid state: Cannot validate on a detached buffer");
  }
}

export function isAscii(input: ArrayBuffer | SharedArrayBuffer | ArrayBufferView): boolean {
  const bytes = bytesToCheck(input);
  for (let i = 0; i < bytes.length; i++) if (bytes[i] > 0x7f) return false;
  return true;
}

// Validate directly without allocating a decoded string. Reject overlong
// encodings, UTF-16 surrogates and code points beyond U+10FFFF.
export function isUtf8(input: ArrayBuffer | SharedArrayBuffer | ArrayBufferView): boolean {
  const bytes = bytesToCheck(input);
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i++];
    if (lead <= 0x7f) continue;
    let remaining: number;
    let min = 0x80;
    let max = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) remaining = 1;
    else if (lead >= 0xe0 && lead <= 0xef) {
      remaining = 2;
      if (lead === 0xe0) min = 0xa0;
      if (lead === 0xed) max = 0x9f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      remaining = 3;
      if (lead === 0xf0) min = 0x90;
      if (lead === 0xf4) max = 0x8f;
    } else return false;
    if (i + remaining > bytes.length || bytes[i] < min || bytes[i] > max) return false;
    i++;
    while (--remaining > 0) {
      const byte = bytes[i++];
      if (byte < 0x80 || byte > 0xbf) return false;
    }
  }
  return true;
}

export const constants = Object.defineProperties({} as { MAX_LENGTH: number; MAX_STRING_LENGTH: number }, {
  MAX_LENGTH: { value: kMaxLength, enumerable: true },
  MAX_STRING_LENGTH: { value: kStringMaxLength, enumerable: true },
});

// the highest character of those that don't have them all
const TRANSCODED: Record<string, number> = { utf8: Infinity, utf16le: Infinity, latin1: 0xff, ascii: 0x7f };

/** The same text in another encoding, with "?" for characters that one doesn't have. */
export function transcode(source: Uint8Array, fromEncoding: string, toEncoding: string): Buffer {
  if (!isUint8Array(source)) throw invalidArgType("source", ONE_OR_THE_OTHER, source);
  if (source.length === 0) return Buffer.alloc(0);
  const [decoding, encoding] = [encodingOf(fromEncoding), encodingOf(toEncoding)];
  if (!decoding || !encoding || !(decoding.name in TRANSCODED) || !(encoding.name in TRANSCODED)) {
    const code = "U_ILLEGAL_ARGUMENT_ERROR";
    throw Object.assign(nodeError(Error, code, `Unable to transcode Buffer [${code}]`), { errno: 1 });
  }
  const highest = TRANSCODED[encoding.name];
  let text = decoding.decode(source);
  if (highest < Infinity) text = Array.from(text, (char) => (char.codePointAt(0)! > highest ? "?" : char)).join("");
  return viewOf(encoding.encode(text)) as unknown as Buffer;
}

export function resolveObjectURL(_id: string): undefined {
  return undefined;
}

const missingInput = () => nodeError(TypeError, "ERR_MISSING_ARGS", 'The "input" argument must be specified');

export function atob(input: string): string {
  if (arguments.length === 0) throw missingInput();
  return globalThis.atob(input);
}

export function btoa(input: string): string {
  if (arguments.length === 0) throw missingInput();
  return globalThis.btoa(input);
}

const bufferModule = {
  Buffer,
  SlowBuffer,
  transcode,
  isUtf8,
  isAscii,
  kMaxLength,
  kStringMaxLength,
  btoa,
  atob,
  constants,
  /** How many bytes of a Buffer are shown. */
  get INSPECT_MAX_BYTES(): number {
    return inspectMaxBytes;
  },
  set INSPECT_MAX_BYTES(value: number) {
    requireNumber(value, "INSPECT_MAX_BYTES", 0);
    inspectMaxBytes = value;
  },
  Blob,
  resolveObjectURL,
  File,
};

export default bufferModule;
