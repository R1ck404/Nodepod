// The arguments of node:fs that say what to do with an open file.
// Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { FS_CONSTANTS } from "../constants/system.js";
import { Buffer } from "../polyfills/buffer.js";
import {
  invalidArgType,
  invalidArgValue,
  outOfRange,
  requireInteger,
  requireObject,
  requireSignal,
} from "./argument-errors.js";

const { O_APPEND, O_CREAT, O_EXCL, O_RDONLY, O_RDWR, O_SYNC, O_TRUNC, O_WRONLY } = FS_CONSTANTS;
const MAX_INT32 = 0x7fffffff;
const ANY_BYTES = "an instance of Buffer, TypedArray, or DataView";
const TEXT_OR_BYTES = "of type string or an instance of Buffer, TypedArray, or DataView";

export type View = ArrayBufferView;

/** Bytes to read or write, and where in the file: null for where it was. */
export interface Transfer {
  bytes: Uint8Array;
  position: number | null;
}

/** Which part of `buffer` to read or write, and where in the file. */
export interface TransferOptions {
  buffer?: View;
  offset?: number | null;
  length?: number | null;
  position?: number | bigint | null;
}

export const isView = (value: unknown): value is View => ArrayBuffer.isView(value);

const bytesOf = (view: View, offset = 0, length = view.byteLength - offset): Uint8Array =>
  new Uint8Array(view.buffer as ArrayBuffer, view.byteOffset + offset, length);

// The file

export const isDescriptor = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_INT32;

export function requireDescriptor(fd: unknown): asserts fd is number {
  requireInteger(fd, "fd", 0, MAX_INT32);
}

/** What 'r+', 'w' and the like stand for. */
export function parseOpenFlags(flags: unknown, name = "flags"): number {
  if (typeof flags === "number") {
    requireInteger(flags, name, -MAX_INT32 - 1, MAX_INT32);
    return flags;
  }
  if (flags == null) return O_RDONLY;
  // [what it starts with] + what may follow in any order: x and s, then +
  const match = /^(?:([rwa])([xs]?)|([xs])([rwa]))(\+?)$/.exec(String(flags));
  const kind = match?.[1] ?? match?.[4];
  const extra = match?.[2] || match?.[3];
  const fits = kind === "a" || (kind === "r" ? extra !== "x" : extra !== "s");
  if (!match || !fits || typeof flags !== "string") throw invalidArgValue("flags", flags);

  let bits = match[5] ? O_RDWR : kind === "r" ? O_RDONLY : O_WRONLY;
  if (kind === "w") bits |= O_TRUNC | O_CREAT;
  if (kind === "a") bits |= O_APPEND | O_CREAT;
  if (extra === "x") bits |= O_EXCL;
  if (extra === "s") bits |= O_SYNC;
  return bits;
}

/** Permissions, as a number or an octal string. */
export function parseFileMode(mode: unknown, name = "mode", fallback?: number): number {
  let bits: unknown = mode ?? fallback;
  if (typeof bits === "string") {
    if (!/^[0-7]+$/.test(bits)) {
      throw invalidArgValue(name, mode, "must be a 32-bit unsigned integer or an octal string");
    }
    bits = parseInt(bits, 8);
  }
  requireInteger(bits, name, 0, 0xffffffff);
  return bits;
}

/** In seconds: of a number, a string with one, or a Date. */
export function parseFileTime(time: unknown, name = "time"): number {
  if (typeof time === "string" && +time == (time as unknown)) return +time;
  if (typeof time === "number" && Number.isFinite(time)) return time < 0 ? Date.now() / 1000 : time;
  if (time instanceof Date || Object.prototype.toString.call(time) === "[object Date]") return (time as Date).getTime() / 1000;
  throw invalidArgType(name, "an instance of Date or Time in seconds", time);
}

/** A user or a group: -1 keeps the one there is, and gives undefined. */
export function parseOwner(id: unknown, name: string): number | undefined {
  requireInteger(id, name, -1, 0xffffffff);
  return id === -1 ? undefined : id;
}

// Bytes

function requireBuffer(buffer: unknown): asserts buffer is View {
  if (!isView(buffer)) throw invalidArgType("buffer", ANY_BYTES, buffer);
}

export function requireBuffers(buffers: unknown): asserts buffers is View[] {
  if (!Array.isArray(buffers) || !buffers.every(isView)) throw invalidArgType("buffers", "an ArrayBufferView[]", buffers);
}

export const toBytes = (buffers: View[]): Uint8Array[] => buffers.map((buffer) => bytesOf(buffer));

/** Where to write several buffers, or where to read them from. */
export const somewhere = (position: unknown): number | null =>
  typeof position === "number" && Number.isSafeInteger(position) && position >= 0 ? position : null;

/** (buffer, offset, length, position) of a read: `bytes` is where they go. */
export function toRead(buffer: unknown, offset: unknown, length: unknown, position: unknown): Transfer {
  requireBuffer(buffer);
  if (offset == null) offset = 0;
  else requireInteger(offset, "offset", 0);
  const start = offset as number;
  const size = (length as number) | 0;
  if (size === 0) return { bytes: new Uint8Array(0), position: null };
  const { byteLength } = buffer;
  if (byteLength === 0) throw invalidArgValue("buffer", buffer, "is empty and cannot be written");
  if (size < 0) throw outOfRange("length", ">= 0", size);
  if (start + size > byteLength) throw outOfRange("length", `<= ${byteLength - start}`, size);
  return { bytes: bytesOf(buffer, start, size), position: toPosition(position, size) };
}

/** -1 is also where it was. */
function toPosition(position: unknown, length: number): number | null {
  if (position == null) return null;
  if (typeof position === "bigint") {
    const last = 2n ** 63n - 1n - BigInt(length);
    if (position < -1n || position > last) throw outOfRange("position", `>= -1 && <= ${last}`, position);
  } else if (typeof position === "number") {
    requireInteger(position, "position", -1);
  } else {
    throw invalidArgType("position", "of type bigint or integer", position);
  }
  return position < 0 ? null : Number(position);
}

/** The same, when the caller gave an object with them. */
export function toReadWith(options: unknown, buffer?: unknown): Transfer & { buffer: View } {
  if (options != null) requireObject(options, "options");
  const given = (options ?? {}) as TransferOptions;
  const target = buffer ?? (given.buffer === undefined ? Buffer.alloc(16384) : given.buffer);
  requireBuffer(target);
  const { offset = 0, length = target.byteLength - (offset as number), position = null } = given;
  return { buffer: target, ...toRead(target, offset, length, position) };
}

/** What to write: part of a buffer, or a string with a position and an encoding. */
export function toWrite(data: unknown, offsetOrOptions?: unknown, length?: unknown, position?: unknown): Transfer {
  if (!isView(data)) {
    if (typeof data !== "string") throw invalidArgType("buffer", TEXT_OR_BYTES, data);
    return { bytes: encodeText(data, length), position: somewhere(offsetOrOptions) };
  }
  const { byteLength } = data;
  let offset = offsetOrOptions;
  if (typeof offsetOrOptions === "object") {
    // (null is for no options)
    const given: TransferOptions = offsetOrOptions ?? {};
    ({ offset = 0, length = byteLength - (offset as number), position = null } = given);
  }
  if (offset == null) offset = 0;
  else requireInteger(offset, "offset", 0);
  const start = offset as number;
  const size = typeof length === "number" ? length : byteLength - start;
  if (start > byteLength) throw outOfRange("offset", `<= ${byteLength}`, start);
  if (size > byteLength - start) throw outOfRange("length", `<= ${byteLength - start}`, size);
  if (size < 0) throw outOfRange("length", ">= 0", size);
  requireInteger(size, "length", 0, MAX_INT32);
  return { bytes: bytesOf(data, start, size), position: somewhere(position) };
}

function encodeText(text: string, encoding: unknown): Uint8Array {
  const known = Buffer.isEncoding(encoding as string) ? (encoding as BufferEncoding) : "utf8";
  if (known.toLowerCase() === "hex" && text.length % 2 !== 0) {
    throw invalidArgValue("encoding", encoding, `is invalid for data of length ${text.length}`);
  }
  return Buffer.from(text, known);
}

// A whole file

export interface FileOptions {
  encoding?: string | null;
  flag?: string | number;
  mode?: number | string;
  flush?: boolean;
  signal?: AbortSignal;
}

/** The options of readFile() and the like: an object, or only an encoding. */
export function toFileOptions(options: unknown): FileOptions {
  if (options == null || typeof options === "function") return {};
  if (typeof options !== "string" && typeof options !== "object") {
    throw invalidArgType("options", "of type string or an instance of Object", options);
  }
  const given = typeof options === "string" ? { encoding: options } : (options as FileOptions);
  const { encoding, signal } = given;
  if (encoding && encoding !== "buffer" && !Buffer.isEncoding(encoding)) {
    throw invalidArgValue("encoding", encoding, "is invalid encoding");
  }
  requireSignal(signal, "options.signal");
  return given;
}

/** What to put in a file. */
export function toContent(data: unknown, encoding?: string | null): Uint8Array {
  if (isView(data)) return bytesOf(data);
  if (typeof data !== "string") throw invalidArgType("data", TEXT_OR_BYTES, data);
  return Buffer.from(data, (encoding || "utf8") as BufferEncoding);
}
