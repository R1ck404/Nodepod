// The format in which V8 writes values, which is what v8.serialize() gives:
// like JSON, but for everything that can be cloned, with objects that occur
// more than once or contain themselves. Version 15, that of Node 22.

import { Buffer } from "../polyfills/buffer.js";
import { inspect } from "../polyfills/inspect.js";
import { nodeError } from "./argument-errors.js";
import { nameClasses } from "./class-names.js";

const VERSION = 15;

const code = (character: string): number => character.charCodeAt(0);

// What kind of value follows.
const TAG = {
  version: 0xff,
  padding: 0,
  undefined: code("_"),
  null: code("0"),
  true: code("T"),
  false: code("F"),
  int32: code("I"),
  uint32: code("U"),
  double: code("N"),
  bigint: code("Z"),
  latin1: code('"'),
  utf16: code("c"),
  utf8: code("S"),
  reference: code("^"),
  object: code("o"),
  objectEnd: code("{"),
  denseArray: code("A"),
  denseArrayEnd: code("$"),
  sparseArray: code("a"),
  sparseArrayEnd: code("@"),
  hole: code("-"),
  date: code("D"),
  trueObject: code("y"),
  falseObject: code("x"),
  numberObject: code("n"),
  bigintObject: code("z"),
  stringObject: code("s"),
  regexp: code("R"),
  map: code(";"),
  mapEnd: code(":"),
  set: code("'"),
  setEnd: code(","),
  arrayBuffer: code("B"),
  resizableBuffer: code("~"),
  transferredBuffer: code("t"),
  sharedBuffer: code("u"),
  view: code("V"),
  error: code("r"),
  host: code("\\"),
} as const;

const ERRORS: Array<[tag: string, Type: ErrorConstructor]> = [
  ["E", EvalError],
  ["R", RangeError],
  ["F", ReferenceError],
  ["S", SyntaxError],
  ["T", TypeError],
  ["U", URIError],
];

// (the bits of a regular expression's flags, from the lowest)
const REGEXP_FLAGS = "gimyusldv";

interface ViewType {
  new (buffer: ArrayBufferLike, offset?: number, length?: number): ArrayBufferView;
  BYTES_PER_ELEMENT?: number;
}
const Float16 = (globalThis as { Float16Array?: ViewType }).Float16Array;
const VIEW_TAGS: Array<[tag: string, Type: ViewType | undefined]> = [
  ["b", Int8Array],
  ["B", Uint8Array],
  ["C", Uint8ClampedArray],
  ["w", Int16Array],
  ["W", Uint16Array],
  ["d", Int32Array],
  ["D", Uint32Array],
  ["f", Float32Array],
  ["F", Float64Array],
  ["q", BigInt64Array],
  ["Q", BigUint64Array],
  ["h", Float16],
  ["?", DataView],
];

const typeOf = (value: unknown): string => Object.prototype.toString.call(value).slice(8, -1);

function callRequired(name: string): TypeError {
  return nodeError(TypeError, "ERR_CONSTRUCT_CALL_REQUIRED", `Class constructor ${name} cannot be invoked without 'new'`);
}

/* ------------------------------------------------------------------ */
/*  Writing                                                            */
/* ------------------------------------------------------------------ */

const numbers = new DataView(new ArrayBuffer(8));
const numberBytes = new Uint8Array(numbers.buffer);

export interface Serializer {
  /** A subclass writes here what isn't plain data. */
  _writeHostObject?(object: object): void;
  _getSharedArrayBufferId?(buffer: SharedArrayBuffer): number;
  _getDataCloneError: (message: string) => Error;
}

export class Serializer {
  #bytes = new Uint8Array(64);
  #length = 0;
  #ids = new Map<object, number>();
  #transferred = new Map<ArrayBuffer, number>();
  #viewsAreHostObjects = false;

  constructor() {
    // (classes are called like this by ones of before ES2015)
    if (!new.target) throw callRequired("Serializer");
  }

  #room(size: number): number {
    const at = this.#length;
    this.#length += size;
    if (this.#length > this.#bytes.length) {
      const bytes = new Uint8Array(Math.max(this.#length, this.#bytes.length * 2));
      bytes.set(this.#bytes.subarray(0, at));
      this.#bytes = bytes;
    }
    return at;
  }

  #byte(value: number): void {
    const at = this.#room(1);
    this.#bytes[at] = value;
  }

  /** Seven bits at a time, the lowest first. */
  #varint(value: number): void {
    while (value >= 0x80) {
      this.#byte((value % 0x80) | 0x80);
      value = Math.floor(value / 0x80);
    }
    this.#byte(value);
  }

  #raw(bytes: Uint8Array): void {
    const at = this.#room(bytes.length);
    this.#bytes.set(bytes, at);
  }

  #double(value: number): void {
    numbers.setFloat64(0, value, true);
    this.#raw(numberBytes);
  }

  #string(value: string): void {
    const { length } = value;
    let isLatin1 = true;
    for (let i = 0; i < length; i++) {
      if (value.charCodeAt(i) > 0xff) {
        isLatin1 = false;
        break;
      }
    }
    if (isLatin1) {
      this.#byte(TAG.latin1);
      this.#varint(length);
      const at = this.#room(length);
      const bytes = this.#bytes;
      for (let i = 0; i < length; i++) bytes[at + i] = value.charCodeAt(i);
      return;
    }
    // (the characters begin at an even position)
    let sizeLength = 1;
    for (let rest = length * 2; rest >= 0x80; rest = Math.floor(rest / 0x80)) sizeLength++;
    if ((this.#length + 1 + sizeLength) % 2) this.#byte(TAG.padding);
    this.#byte(TAG.utf16);
    this.#varint(length * 2);
    const at = this.#room(length * 2);
    const bytes = this.#bytes;
    for (let i = 0; i < length; i++) {
      const unit = value.charCodeAt(i);
      bytes[at + i * 2] = unit & 0xff;
      bytes[at + i * 2 + 1] = unit >> 8;
    }
  }

  #number(value: number): void {
    if (Number.isInteger(value) && value === (value | 0) && !Object.is(value, -0)) {
      this.#byte(TAG.int32);
      this.#varint(((value << 1) ^ (value >> 31)) >>> 0);
    } else {
      this.#byte(TAG.double);
      this.#double(value);
    }
  }

  #bigint(value: bigint): void {
    let rest = value < 0n ? -value : value;
    const words: bigint[] = [];
    for (; rest > 0n; rest >>= 64n) words.push(rest & 0xffffffffffffffffn);
    this.#varint(words.length * 16 + (value < 0n ? 1 : 0));
    for (const word of words) {
      numbers.setBigUint64(0, word, true);
      this.#raw(numberBytes);
    }
  }

  #cannotClone(what: string): Error {
    return this._getDataCloneError(`${what} could not be cloned.`);
  }

  #value(value: unknown): void {
    switch (typeof value) {
      case "undefined": return this.#byte(TAG.undefined);
      case "boolean": return this.#byte(value ? TAG.true : TAG.false);
      case "number": return this.#number(value);
      case "string": return this.#string(value);
      case "bigint":
        this.#byte(TAG.bigint);
        return this.#bigint(value);
      case "object":
        if (value === null) return this.#byte(TAG.null);
        // the memory of a view comes before the view itself
        if (ArrayBuffer.isView(value) && !this.#viewsAreHostObjects && !this.#ids.has(value)) this.#object(value.buffer);
        return this.#object(value);
      default: throw this.#cannotClone(String(value));
    }
  }

  #object(value: object): void {
    const known = this.#ids.get(value);
    if (known !== undefined) {
      this.#byte(TAG.reference);
      return this.#varint(known);
    }
    this.#ids.set(value, this.#ids.size);
    if (Array.isArray(value)) return this.#array(value);
    const type = typeOf(value);
    // (the name can also be one that a program gave its own object)
    if (ArrayBuffer.isView(value)) return this.#view(value);
    if (type === "Object") return this.#plain(value);
    if (value instanceof Date) {
      this.#byte(TAG.date);
      return this.#double(value.getTime());
    }
    if (value instanceof Map) {
      // (a copy: a getter may change it)
      const entries = [...value];
      this.#byte(TAG.map);
      for (const [key, item] of entries) {
        this.#value(key);
        this.#value(item);
      }
      this.#byte(TAG.mapEnd);
      return this.#varint(entries.length * 2);
    }
    if (value instanceof Set) {
      const items = [...value];
      this.#byte(TAG.set);
      for (const item of items) this.#value(item);
      this.#byte(TAG.setEnd);
      return this.#varint(items.length);
    }
    if (value instanceof RegExp) {
      this.#byte(TAG.regexp);
      this.#string(value.source);
      let bits = 0;
      for (const flag of value.flags) bits |= 1 << REGEXP_FLAGS.indexOf(flag);
      return this.#varint(bits);
    }
    if (type === "Error" || value instanceof Error) return this.#error(value as Error);
    if (value instanceof ArrayBuffer) return this.#arrayBuffer(value);
    if (type === "SharedArrayBuffer") {
      if (typeof this._getSharedArrayBufferId !== "function") throw this.#cannotClone("#<SharedArrayBuffer>");
      this.#byte(TAG.sharedBuffer);
      return this.#varint(this._getSharedArrayBufferId(value as SharedArrayBuffer));
    }
    if (value instanceof Number || value instanceof String || value instanceof Boolean || type === "BigInt" || type === "Symbol") {
      return this.#wrapper(value.valueOf(), value);
    }
    const shown = UNCLONEABLE[type];
    if (shown) throw this.#cannotClone(shown);
    this.#plain(value);
  }

  #wrapper(value: unknown, object: object): void {
    switch (typeof value) {
      case "boolean": return this.#byte(value ? TAG.trueObject : TAG.falseObject);
      case "number":
        this.#byte(TAG.numberObject);
        return this.#double(value);
      case "string":
        this.#byte(TAG.stringObject);
        return this.#string(value);
      case "bigint":
        this.#byte(TAG.bigintObject);
        return this.#bigint(value);
      case "symbol": throw this.#cannotClone("[object Symbol]");
      default: this.#plain(object);
    }
  }

  /** Writes the properties, and gives their number. */
  #properties(object: object, keys: string[]): number {
    let count = 0;
    for (const key of keys) {
      // (a getter before it may have removed it)
      if (count > 0 && !Object.hasOwn(object, key)) continue;
      const index = Number(key);
      if (index >= 0 && index < 2 ** 32 - 1 && String(index) === key) this.#number(index);
      else this.#string(key);
      this.#value((object as Record<string, unknown>)[key]);
      count++;
    }
    return count;
  }

  #plain(object: object): void {
    this.#byte(TAG.object);
    const count = this.#properties(object, Object.keys(object));
    this.#byte(TAG.objectEnd);
    this.#varint(count);
  }

  #array(array: unknown[]): void {
    const { length } = array;
    const keys = Object.keys(array);
    // all of them there, and nothing else than elements first
    const isDense = keys.length >= length && (length === 0 || keys[length - 1] === String(length - 1));
    this.#byte(isDense ? TAG.denseArray : TAG.sparseArray);
    this.#varint(length);
    if (isDense) {
      for (let i = 0; i < length; i++) {
        if (i in array) this.#value(array[i]);
        else this.#byte(TAG.hole);
      }
    }
    const count = this.#properties(array, isDense ? keys.slice(length) : keys);
    this.#byte(isDense ? TAG.denseArrayEnd : TAG.sparseArrayEnd);
    this.#varint(count);
    this.#varint(length);
  }

  #error(error: Error): void {
    this.#byte(TAG.error);
    const tag = ERRORS.find(([, Type]) => Type.name === String(error.name))?.[0];
    if (tag) this.#byte(code(tag));
    const text = (key: "message" | "stack"): unknown => Object.getOwnPropertyDescriptor(error, key) && error[key];
    const message = text("message");
    if (message !== undefined) {
      this.#byte(code("m"));
      this.#string(String(message));
    }
    if (typeof error.stack === "string") {
      this.#byte(code("s"));
      this.#string(error.stack);
    }
    if (Object.hasOwn(error, "cause")) {
      this.#byte(code("c"));
      this.#value(error.cause);
    }
    this.#byte(code("."));
  }

  #arrayBuffer(buffer: ArrayBuffer): void {
    const id = this.#transferred.get(buffer);
    if (id !== undefined) {
      this.#byte(TAG.transferredBuffer);
      return this.#varint(id);
    }
    const { resizable, maxByteLength } = buffer as ArrayBuffer & { resizable?: boolean; maxByteLength?: number };
    this.#byte(resizable ? TAG.resizableBuffer : TAG.arrayBuffer);
    this.#varint(buffer.byteLength);
    if (resizable) this.#varint(maxByteLength!);
    this.#raw(new Uint8Array(buffer));
  }

  #view(view: ArrayBufferView): void {
    if (this.#viewsAreHostObjects) {
      if (typeof this._writeHostObject !== "function") throw this.#cannotClone(`#<${typeOf(view)}>`);
      this.#byte(TAG.host);
      this._writeHostObject(view);
      return;
    }
    const tag = VIEW_TAGS.find(([, Type]) => Type && view instanceof Type)![0];
    this.#byte(TAG.view);
    this.#byte(code(tag));
    this.#varint(view.byteOffset);
    this.#varint(view.byteLength);
    this.#varint(0);
  }

  writeHeader(): void {
    this.#byte(TAG.version);
    this.#byte(VERSION);
  }

  writeValue(value: unknown): boolean {
    this.#value(value);
    return true;
  }

  /** What is written so far. */
  releaseBuffer(): Buffer {
    const bytes = this.#bytes;
    const length = this.#length;
    this.#bytes = new Uint8Array(0);
    this.#length = 0;
    return Buffer.from(bytes.buffer, 0, length);
  }

  /** The memory goes another way: only its number is written. */
  transferArrayBuffer(id: number, buffer: ArrayBuffer): void {
    this.#transferred.set(buffer, id);
  }

  writeUint32(value: number): void {
    this.#varint(value >>> 0);
  }

  writeUint64(high: number, low: number): void {
    let rest = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
    for (; rest >= 0x80n; rest >>= 7n) this.#byte(Number(rest & 0x7fn) | 0x80);
    this.#byte(Number(rest));
  }

  writeDouble(value: number): void {
    this.#double(value);
  }

  writeRawBytes(source: ArrayBufferView): void {
    if (!ArrayBuffer.isView(source)) {
      throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", "source must be a TypedArray or a DataView");
    }
    this.#raw(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
  }

  _setTreatArrayBufferViewsAsHostObjects(isHost: boolean): void {
    this.#viewsAreHostObjects = !!isHost;
  }
}

Serializer.prototype._getDataCloneError = Error as unknown as (message: string) => Error;

// Objects that hold on to something that can't be written. Other objects of a
// browser are seen as plain ones, as those of a program are.
const UNCLONEABLE: Record<string, string> = { __proto__: null as never, Arguments: "#<Object>" };
for (const type of ["WeakMap", "WeakSet", "WeakRef", "Promise", "MessagePort", "Worker"]) UNCLONEABLE[type] = `#<${type}>`;
for (const type of ["Generator", "AsyncGenerator", "Map Iterator", "Set Iterator", "Array Iterator", "String Iterator"]) {
  UNCLONEABLE[type] = `[object ${type}]`;
}

/* ------------------------------------------------------------------ */
/*  Reading                                                            */
/* ------------------------------------------------------------------ */

const unreadable = (): Error => new Error("Unable to deserialize cloned data.");

export interface Deserializer {
  _readHostObject?(): object;
}

export class Deserializer {
  readonly buffer: Uint8Array;
  #bytes: Uint8Array;
  #at = 0;
  #version = 0;
  #objects: unknown[] = [];
  #transferred = new Map<number, ArrayBufferLike>();

  constructor(buffer: ArrayBufferView) {
    if (!new.target) throw callRequired("Deserializer");
    if (!ArrayBuffer.isView(buffer)) {
      throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", "buffer must be a TypedArray or a DataView");
    }
    this.buffer = buffer as Uint8Array;
    this.#bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }

  #byte(): number {
    if (this.#at >= this.#bytes.length) throw unreadable();
    return this.#bytes[this.#at++];
  }

  #varint(): number {
    let value = 0;
    for (let scale = 1; ; scale *= 0x80) {
      const byte = this.#byte();
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
    }
  }

  #raw(length: number): Uint8Array {
    if (length > this.#bytes.length - this.#at) throw unreadable();
    this.#at += length;
    return this.#bytes.subarray(this.#at - length, this.#at);
  }

  #double(): number {
    numberBytes.set(this.#raw(8));
    return numbers.getFloat64(0, true);
  }

  #tag(): number {
    for (;;) {
      const tag = this.#byte();
      if (tag !== TAG.padding) return tag;
    }
  }

  #peekTag(): number {
    let at = this.#at;
    while (this.#bytes[at] === TAG.padding) at++;
    return this.#bytes[at];
  }

  #stringOf(tag: number): string {
    const bytes = this.#raw(this.#varint());
    if (tag === TAG.utf8) return new TextDecoder().decode(bytes);
    const characters = tag === TAG.latin1 ? bytes : new Uint16Array(bytes.slice().buffer);
    let text = "";
    for (let i = 0; i < characters.length; i += 0x2000) {
      text += String.fromCharCode.apply(null, characters.subarray(i, i + 0x2000) as unknown as number[]);
    }
    return text;
  }

  #string(): string {
    const tag = this.#tag();
    if (tag !== TAG.latin1 && tag !== TAG.utf16 && tag !== TAG.utf8) throw unreadable();
    return this.#stringOf(tag);
  }

  #bigint(): bigint {
    const bits = this.#varint();
    const bytes = this.#raw((bits & 0xff) >> 1 | (Math.floor(bits / 256) * 128));
    let value = 0n;
    for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
    return bits & 1 ? -value : value;
  }

  /** Something that can refer to itself has its number before its contents are read. */
  #known<T>(object: T): T {
    this.#objects.push(object);
    return object;
  }

  #value(): unknown {
    const tag = this.#tag();
    switch (tag) {
      case TAG.undefined: return undefined;
      case TAG.null: return null;
      case TAG.true: return true;
      case TAG.false: return false;
      case TAG.int32: {
        const value = this.#varint();
        return (value >>> 1) ^ -(value & 1);
      }
      case TAG.uint32: return this.#varint();
      case TAG.double: return this.#double();
      case TAG.bigint: return this.#bigint();
      case TAG.latin1:
      case TAG.utf16:
      case TAG.utf8: return this.#stringOf(tag);
      case TAG.reference: {
        const id = this.#varint();
        if (id >= this.#objects.length) throw unreadable();
        const object = this.#objects[id];
        return this.#viewOf(object);
      }
      case TAG.object: {
        const object = this.#known({});
        this.#properties(object, TAG.objectEnd);
        return object;
      }
      case TAG.denseArray: {
        const length = this.#varint();
        if (length > this.#bytes.length - this.#at) throw unreadable();
        const array = this.#known(new Array(length));
        for (let i = 0; i < length; i++) {
          if (this.#peekTag() === TAG.hole) this.#tag();
          else array[i] = this.#value();
        }
        this.#properties(array, TAG.denseArrayEnd);
        this.#varint();
        return array;
      }
      case TAG.sparseArray: {
        const array = this.#known(new Array(this.#varint()));
        this.#properties(array, TAG.sparseArrayEnd);
        this.#varint();
        return array;
      }
      case TAG.date: return this.#known(new Date(this.#double()));
      case TAG.trueObject: return this.#known(Object(true));
      case TAG.falseObject: return this.#known(Object(false));
      case TAG.numberObject: return this.#known(Object(this.#double()));
      case TAG.bigintObject: return this.#known(Object(this.#bigint()));
      case TAG.stringObject: return this.#known(Object(this.#string()));
      case TAG.regexp: {
        const source = this.#string();
        const bits = this.#varint();
        return this.#known(new RegExp(source, [...REGEXP_FLAGS].filter((_, i) => bits & (1 << i)).join("")));
      }
      case TAG.map: {
        const map = this.#known(new Map());
        while (this.#peekTag() !== TAG.mapEnd) map.set(this.#value(), this.#value());
        this.#tag();
        if (this.#varint() < map.size * 2) throw unreadable();
        return map;
      }
      case TAG.set: {
        const set = this.#known(new Set());
        while (this.#peekTag() !== TAG.setEnd) set.add(this.#value());
        this.#tag();
        if (this.#varint() < set.size) throw unreadable();
        return set;
      }
      case TAG.arrayBuffer: return this.#viewOf(this.#known(this.#raw(this.#varint()).slice().buffer));
      case TAG.resizableBuffer: {
        const length = this.#varint();
        const maxByteLength = this.#varint();
        const buffer = new (ArrayBuffer as any)(length, { maxByteLength });
        new Uint8Array(buffer).set(this.#raw(length));
        return this.#viewOf(this.#known(buffer));
      }
      case TAG.transferredBuffer:
      case TAG.sharedBuffer: {
        const buffer = this.#transferred.get(this.#varint());
        if (!buffer) throw unreadable();
        return this.#viewOf(this.#known(buffer));
      }
      case TAG.error: return this.#error();
      case TAG.host: {
        const id = this.#objects.push(undefined) - 1;
        if (typeof this._readHostObject !== "function") throw unreadable();
        return (this.#objects[id] = this._readHostObject());
      }
      default: throw unreadable();
    }
  }

  /** The view on a buffer that may follow it. */
  #viewOf(buffer: unknown): unknown {
    if (!(buffer instanceof ArrayBuffer) && typeOf(buffer) !== "SharedArrayBuffer") return buffer;
    if (this.#peekTag() !== TAG.view) return buffer;
    this.#tag();
    const tag = String.fromCharCode(this.#byte());
    const offset = this.#varint();
    const length = this.#varint();
    if (this.#version >= 14) this.#varint();
    const Type = VIEW_TAGS.find(([name]) => name === tag)?.[1];
    if (!Type) throw unreadable();
    return this.#known(new Type(buffer as ArrayBuffer, offset, length / (Type.BYTES_PER_ELEMENT ?? 1)));
  }

  #properties(object: object, end: number): void {
    let count = 0;
    while (this.#peekTag() !== end) {
      const key = this.#value();
      if (typeof key !== "string" && typeof key !== "number") throw unreadable();
      const value = this.#value();
      // (also when it's `__proto__`)
      if (key === "__proto__") Object.defineProperty(object, key, { value, configurable: true, enumerable: true, writable: true });
      else (object as Record<string, unknown>)[key] = value;
      count++;
    }
    this.#tag();
    if (this.#varint() !== count) throw unreadable();
  }

  #error(): Error {
    const id = this.#objects.push(undefined) - 1;
    let Type: ErrorConstructor = Error;
    let message: string | undefined;
    let stack: string | undefined;
    let cause: { cause: unknown } | undefined;
    for (;;) {
      const tag = String.fromCharCode(this.#varint());
      if (tag === ".") break;
      if (tag === "m") message = this.#string();
      else if (tag === "s") stack = this.#string();
      else if (tag === "c") cause = { cause: this.#value() };
      else {
        const known = ERRORS.find(([name]) => name === tag);
        if (!known) throw unreadable();
        Type = known[1];
      }
    }
    const error = new Type(message, cause);
    Object.defineProperty(error, "stack", { value: stack, configurable: true, writable: true });
    return (this.#objects[id] = error) as Error;
  }

  readHeader(): boolean {
    const [tag, version] = this.#bytes.subarray(this.#at, this.#at + 2);
    if (tag !== TAG.version || !(version <= VERSION)) {
      throw new Error("Unable to deserialize cloned data due to invalid or unsupported version.");
    }
    this.#at += 2;
    this.#version = version;
    return true;
  }

  readValue(): unknown {
    return this.#value();
  }

  getWireFormatVersion(): number {
    return this.#version;
  }

  /** What belongs to the number of a buffer that went another way. */
  transferArrayBuffer(id: number, buffer: ArrayBufferLike): void {
    if (!(buffer instanceof ArrayBuffer) && typeOf(buffer) !== "SharedArrayBuffer") {
      throw nodeError(TypeError, "ERR_INVALID_ARG_TYPE", '"arrayBuffer" must be an ArrayBuffer or SharedArrayBuffer');
    }
    this.#transferred.set(id, buffer);
  }

  #reading<T>(name: string, read: () => T): T {
    try {
      return read();
    } catch {
      throw new Error(`${name}() failed`);
    }
  }

  readUint32(): number {
    return this.#reading("ReadUint32", () => this.#varint());
  }

  readUint64(): [high: number, low: number] {
    return this.#reading("ReadUint64", () => {
      let value = 0n;
      for (let shift = 0n; ; shift += 7n) {
        const byte = this.#byte();
        value |= BigInt(byte & 0x7f) << shift;
        if (byte < 0x80) break;
      }
      return [Number(value >> 32n), Number(value & 0xffffffffn)];
    });
  }

  readDouble(): number {
    return this.#reading("ReadDouble", () => this.#double());
  }

  /** Gives where in the buffer they are. */
  _readRawBytes(length: number): number {
    this.#reading("ReadRawBytes", () => this.#raw(length));
    return this.#at - length;
  }

  readRawBytes(length: number): Buffer {
    const offset = this._readRawBytes(length);
    return Buffer.from(this.buffer.buffer as ArrayBuffer, this.buffer.byteOffset + offset, length);
  }
}

/* ------------------------------------------------------------------ */
/*  The ones of v8.serialize()                                         */
/* ------------------------------------------------------------------ */

// The memory of a Buffer is often that of many, so a view is written with its
// own part only. This is the number of its type.
const VIEWS: Array<ViewType | undefined> = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
  Float32Array, Float64Array, DataView, Buffer as unknown as ViewType, BigInt64Array, BigUint64Array, Float16,
];

export class DefaultSerializer extends Serializer {
  constructor() {
    super();
    this._setTreatArrayBufferViewsAsHostObjects(true);
  }

  _writeHostObject(view: object): void {
    const index = Buffer.isBuffer(view)
      ? VIEWS.indexOf(Buffer as unknown as ViewType)
      : VIEWS.findIndex((Type) => Type && Type !== (Buffer as unknown) && typeOf(view) === Type.name);
    if (index === -1) throw new (this._getDataCloneError as any)(`Unserializable host object: ${inspect(view)}`);
    const { buffer, byteOffset, byteLength } = view as ArrayBufferView;
    this.writeUint32(index);
    this.writeUint32(byteLength);
    this.writeRawBytes(new Uint8Array(buffer, byteOffset, byteLength));
  }
}

export class DefaultDeserializer extends Deserializer {
  _readHostObject(): object {
    const Type = VIEWS[this.readUint32()];
    if (!Type) throw unreadable();
    const byteLength = this.readUint32();
    const start = this.buffer.byteOffset + this._readRawBytes(byteLength);
    const memory = this.buffer.buffer as ArrayBuffer;
    if (Type === (Buffer as unknown)) return Buffer.from(memory, start, byteLength);
    const size = Type.BYTES_PER_ELEMENT ?? 1;
    // (numbers of several bytes have to begin at a multiple of their size)
    if (start % size === 0) return new Type(memory, start, byteLength / size);
    return new Type(memory.slice(start, start + byteLength), 0, byteLength / size);
  }
}

nameClasses({ Serializer, Deserializer, DefaultSerializer, DefaultDeserializer });

export function serialize(value: unknown): Buffer {
  const serializer = new DefaultSerializer();
  serializer.writeHeader();
  serializer.writeValue(value);
  return serializer.releaseBuffer();
}

/** Also takes what JSON makes of a Buffer, which is how one gets to another process. */
export function deserialize(buffer: ArrayBufferView | { type: "Buffer"; data: number[] }): unknown {
  const isJson = !ArrayBuffer.isView(buffer) && (buffer as { type?: unknown } | undefined)?.type === "Buffer";
  const deserializer = new DefaultDeserializer(isJson ? Buffer.from(buffer as any) : (buffer as ArrayBufferView));
  deserializer.readHeader();
  return deserializer.readValue();
}
