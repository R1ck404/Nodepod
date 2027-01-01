// How a Buffer reads and writes numbers. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { invalidArgType, nodeError, outOfRange } from "./argument-errors.js";

type Bytes = Uint8Array;

function boundsError(value: number, last: number, name = "offset"): Error {
  if (typeof value !== "number") return invalidArgType(name, "of type number", value);
  if (Math.floor(value) !== value) return outOfRange(name, "an integer", value);
  if (last < 0) return nodeError(RangeError, "ERR_BUFFER_OUT_OF_BOUNDS", "Attempt to access memory outside buffer bounds");
  return outOfRange(name, `>= ${name === "offset" ? 0 : 1} and <= ${last}`, value);
}

/** Throws unless there are `size` bytes from `offset` on. */
function check(bytes: Bytes, offset: number, size: number): void {
  if (typeof offset !== "number" || bytes[offset] === undefined || bytes[offset + size - 1] === undefined) {
    throw boundsError(offset, bytes.length - size);
  }
}

function checkValue(value: number | bigint, min: number | bigint, max: number | bigint, size: number): void {
  // (neither is true for what isn't a number: NaN is written as 0)
  if (!(value > max || value < min)) return;
  const n = typeof min === "bigint" ? "n" : "";
  const bits = size * 8;
  let range = `>= ${min}${n} and <= ${max}${n}`;
  if (size > 4) {
    range = min == 0 ? `>= 0${n} and < 2${n} ** ${bits}${n}` : `>= -(2${n} ** ${bits - 1}${n}) and < 2${n} ** ${bits - 1}${n}`;
  }
  throw outOfRange("value", range, value);
}

function requireWidth(offset: unknown, width: number): void {
  if (offset === undefined) throw invalidArgType("offset", "of type number", offset);
  if (typeof width !== "number" || !(width >= 1 && width <= 6) || Math.floor(width) !== width) {
    throw boundsError(width, 6, "byteLength");
  }
}

/* ---------- one to four bytes ---------- */

function readUInt8(this: Bytes, offset = 0): number {
  check(this, offset, 1);
  return this[offset];
}

function readUInt16LE(this: Bytes, offset = 0): number {
  check(this, offset, 2);
  return this[offset] | (this[offset + 1] << 8);
}

function readUInt16BE(this: Bytes, offset = 0): number {
  check(this, offset, 2);
  return (this[offset] << 8) | this[offset + 1];
}

function readInt32LE(this: Bytes, offset = 0): number {
  check(this, offset, 4);
  return this[offset] | (this[offset + 1] << 8) | (this[offset + 2] << 16) | (this[offset + 3] << 24);
}

function readInt32BE(this: Bytes, offset = 0): number {
  check(this, offset, 4);
  return (this[offset] << 24) | (this[offset + 1] << 16) | (this[offset + 2] << 8) | this[offset + 3];
}

function readUInt32LE(this: Bytes, offset = 0): number {
  return readInt32LE.call(this, offset) >>> 0;
}

function readUInt32BE(this: Bytes, offset = 0): number {
  return readInt32BE.call(this, offset) >>> 0;
}

function readInt8(this: Bytes, offset = 0): number {
  return (readUInt8.call(this, offset) << 24) >> 24;
}

function readInt16LE(this: Bytes, offset = 0): number {
  return (readUInt16LE.call(this, offset) << 16) >> 16;
}

function readInt16BE(this: Bytes, offset = 0): number {
  return (readUInt16BE.call(this, offset) << 16) >> 16;
}

function write8(bytes: Bytes, value: number, offset: number, min: number, max: number): number {
  value = +value;
  checkValue(value, min, max, 1);
  check(bytes, offset, 1);
  bytes[offset] = value;
  return offset + 1;
}

function write16LE(bytes: Bytes, value: number, offset: number, min: number, max: number): number {
  value = +value;
  checkValue(value, min, max, 2);
  check(bytes, offset, 2);
  bytes[offset] = value;
  bytes[offset + 1] = value >>> 8;
  return offset + 2;
}

function write16BE(bytes: Bytes, value: number, offset: number, min: number, max: number): number {
  value = +value;
  checkValue(value, min, max, 2);
  check(bytes, offset, 2);
  bytes[offset] = value >>> 8;
  bytes[offset + 1] = value;
  return offset + 2;
}

function write32LE(bytes: Bytes, value: number, offset: number, min: number, max: number): number {
  value = +value;
  checkValue(value, min, max, 4);
  check(bytes, offset, 4);
  bytes[offset] = value;
  bytes[offset + 1] = value >>> 8;
  bytes[offset + 2] = value >>> 16;
  bytes[offset + 3] = value >>> 24;
  return offset + 4;
}

function write32BE(bytes: Bytes, value: number, offset: number, min: number, max: number): number {
  value = +value;
  checkValue(value, min, max, 4);
  check(bytes, offset, 4);
  bytes[offset] = value >>> 24;
  bytes[offset + 1] = value >>> 16;
  bytes[offset + 2] = value >>> 8;
  bytes[offset + 3] = value;
  return offset + 4;
}

/* ---------- one to six bytes ---------- */

function readUIntLE(this: Bytes, offset: number, width: number): number {
  requireWidth(offset, width);
  check(this, offset, width);
  let value = 0;
  for (let i = width - 1; i >= 0; i--) value = value * 256 + this[offset + i];
  return value;
}

function readUIntBE(this: Bytes, offset: number, width: number): number {
  requireWidth(offset, width);
  check(this, offset, width);
  let value = 0;
  for (let i = 0; i < width; i++) value = value * 256 + this[offset + i];
  return value;
}

const signed = (value: number, width: number): number => (value >= 2 ** (width * 8 - 1) ? value - 2 ** (width * 8) : value);

function readIntLE(this: Bytes, offset: number, width: number): number {
  return signed(readUIntLE.call(this, offset, width), width);
}

function readIntBE(this: Bytes, offset: number, width: number): number {
  return signed(readUIntBE.call(this, offset, width), width);
}

/** Writes from `offset` on, or with a `step` of -1 back to it. */
function writeWide(bytes: Bytes, value: number, offset: number, width: number, isSigned: boolean, step: 1 | -1): number {
  requireWidth(offset, width);
  value = +value;
  const limit = 2 ** (width * 8 - (isSigned ? 1 : 0));
  checkValue(value, isSigned ? -limit : 0, limit - 1, width);
  check(bytes, offset, width);
  let rest = Math.trunc(value) || 0;
  for (let i = step === 1 ? offset : offset + width - 1, left = width; left > 0; i += step, left--) {
    bytes[i] = rest;
    rest = Math.floor(rest / 256);
  }
  return offset + width;
}

/* ---------- eight bytes ---------- */

function readBigUInt64LE(this: Bytes, offset = 0): bigint {
  check(this, offset, 8);
  return (BigInt(readUInt32LE.call(this, offset + 4)) << 32n) + BigInt(readUInt32LE.call(this, offset));
}

function readBigUInt64BE(this: Bytes, offset = 0): bigint {
  check(this, offset, 8);
  return (BigInt(readUInt32BE.call(this, offset)) << 32n) + BigInt(readUInt32BE.call(this, offset + 4));
}

function readBigInt64LE(this: Bytes, offset = 0): bigint {
  check(this, offset, 8);
  return (BigInt(readInt32LE.call(this, offset + 4)) << 32n) + BigInt(readUInt32LE.call(this, offset));
}

function readBigInt64BE(this: Bytes, offset = 0): bigint {
  check(this, offset, 8);
  return (BigInt(readInt32BE.call(this, offset)) << 32n) + BigInt(readUInt32BE.call(this, offset + 4));
}

function writeBig(bytes: Bytes, value: bigint, offset: number, min: bigint, max: bigint, isLittle: boolean): number {
  checkValue(value, min, max, 8);
  check(bytes, offset, 8);
  const low = Number(value & 0xffffffffn);
  const high = Number((value >> 32n) & 0xffffffffn);
  if (isLittle) {
    write32LE(bytes, low, offset, 0, 0xffffffff);
    return write32LE(bytes, high, offset + 4, 0, 0xffffffff);
  }
  write32BE(bytes, high, offset, 0, 0xffffffff);
  return write32BE(bytes, low, offset + 4, 0, 0xffffffff);
}

const MAX_UINT64 = 0xffffffffffffffffn;
const MIN_INT64 = -0x8000000000000000n;
const MAX_INT64 = 0x7fffffffffffffffn;

/* ---------- with a fraction ---------- */

const float32 = new Float32Array(1);
const float64 = new Float64Array(1);
const bytesOf32 = new Uint8Array(float32.buffer);
const bytesOf64 = new Uint8Array(float64.buffer);

// (`flip` is 0 for the order of the machine, or the highest index for the other one)
function readFloat(bytes: Bytes, offset: number, from: Float32Array | Float64Array, raw: Uint8Array, flip: number): number {
  const size = raw.length;
  check(bytes, offset, size);
  for (let i = 0; i < size; i++) raw[i ^ flip] = bytes[offset + i];
  return from[0];
}

function writeFloat(bytes: Bytes, value: number, offset: number, into: Float32Array | Float64Array, raw: Uint8Array, flip: number): number {
  const size = raw.length;
  value = +value;
  check(bytes, offset, size);
  into[0] = value;
  for (let i = 0; i < size; i++) bytes[offset + i] = raw[i ^ flip];
  return offset + size;
}

float32[0] = -1;
const isBigEndian = bytesOf32[3] === 0;
const little = (size: number): number => (isBigEndian ? size - 1 : 0);
const big = (size: number): number => (isBigEndian ? 0 : size - 1);
const [little4, little8, big4, big8] = [little(4), little(8), big(4), big(8)];

/** With both ways to write "UInt". */
function bothNames<T extends object>(methods: T): T {
  for (const [name, method] of Object.entries(methods)) {
    (methods as Record<string, unknown>)[name.replace("UInt", "Uint")] = method;
  }
  return methods;
}

type Write = (this: Bytes, value: number, offset?: number) => number;
type WriteWide = (this: Bytes, value: number, offset: number, width: number) => number;
type WriteBig = (this: Bytes, value: bigint, offset?: number) => number;
type Read = (this: Bytes, offset?: number) => number;

export const numberMethods = bothNames({
  readUInt8,
  readUInt16LE,
  readUInt16BE,
  readUInt32LE,
  readUInt32BE,
  readInt8,
  readInt16LE,
  readInt16BE,
  readInt32LE,
  readInt32BE,
  readUIntLE,
  readUIntBE,
  readIntLE,
  readIntBE,
  readBigUInt64LE,
  readBigUInt64BE,
  readBigInt64LE,
  readBigInt64BE,
  readFloatLE: function readFloatLE(offset = 0) {
    return readFloat(this, offset, float32, bytesOf32, little4);
  } as Read,
  readFloatBE: function readFloatBE(offset = 0) {
    return readFloat(this, offset, float32, bytesOf32, big4);
  } as Read,
  readDoubleLE: function readDoubleLE(offset = 0) {
    return readFloat(this, offset, float64, bytesOf64, little8);
  } as Read,
  readDoubleBE: function readDoubleBE(offset = 0) {
    return readFloat(this, offset, float64, bytesOf64, big8);
  } as Read,

  writeUInt8: function writeUInt8(value, offset = 0) {
    return write8(this, value, offset, 0, 0xff);
  } as Write,
  writeUInt16LE: function writeUInt16LE(value, offset = 0) {
    return write16LE(this, value, offset, 0, 0xffff);
  } as Write,
  writeUInt16BE: function writeUInt16BE(value, offset = 0) {
    return write16BE(this, value, offset, 0, 0xffff);
  } as Write,
  writeUInt32LE: function writeUInt32LE(value, offset = 0) {
    return write32LE(this, value, offset, 0, 0xffffffff);
  } as Write,
  writeUInt32BE: function writeUInt32BE(value, offset = 0) {
    return write32BE(this, value, offset, 0, 0xffffffff);
  } as Write,
  writeInt8: function writeInt8(value, offset = 0) {
    return write8(this, value, offset, -0x80, 0x7f);
  } as Write,
  writeInt16LE: function writeInt16LE(value, offset = 0) {
    return write16LE(this, value, offset, -0x8000, 0x7fff);
  } as Write,
  writeInt16BE: function writeInt16BE(value, offset = 0) {
    return write16BE(this, value, offset, -0x8000, 0x7fff);
  } as Write,
  writeInt32LE: function writeInt32LE(value, offset = 0) {
    return write32LE(this, value, offset, -0x80000000, 0x7fffffff);
  } as Write,
  writeInt32BE: function writeInt32BE(value, offset = 0) {
    return write32BE(this, value, offset, -0x80000000, 0x7fffffff);
  } as Write,
  writeUIntLE: function writeUIntLE(value, offset, width) {
    return writeWide(this, value, offset, width, false, 1);
  } as WriteWide,
  writeUIntBE: function writeUIntBE(value, offset, width) {
    return writeWide(this, value, offset, width, false, -1);
  } as WriteWide,
  writeIntLE: function writeIntLE(value, offset, width) {
    return writeWide(this, value, offset, width, true, 1);
  } as WriteWide,
  writeIntBE: function writeIntBE(value, offset, width) {
    return writeWide(this, value, offset, width, true, -1);
  } as WriteWide,
  writeBigUInt64LE: function writeBigUInt64LE(value, offset = 0) {
    return writeBig(this, value, offset, 0n, MAX_UINT64, true);
  } as WriteBig,
  writeBigUInt64BE: function writeBigUInt64BE(value, offset = 0) {
    return writeBig(this, value, offset, 0n, MAX_UINT64, false);
  } as WriteBig,
  writeBigInt64LE: function writeBigInt64LE(value, offset = 0) {
    return writeBig(this, value, offset, MIN_INT64, MAX_INT64, true);
  } as WriteBig,
  writeBigInt64BE: function writeBigInt64BE(value, offset = 0) {
    return writeBig(this, value, offset, MIN_INT64, MAX_INT64, false);
  } as WriteBig,
  writeFloatLE: function writeFloatLE(value, offset = 0) {
    return writeFloat(this, value, offset, float32, bytesOf32, little4);
  } as Write,
  writeFloatBE: function writeFloatBE(value, offset = 0) {
    return writeFloat(this, value, offset, float32, bytesOf32, big4);
  } as Write,
  writeDoubleLE: function writeDoubleLE(value, offset = 0) {
    return writeFloat(this, value, offset, float64, bytesOf64, little8);
  } as Write,
  writeDoubleBE: function writeDoubleBE(value, offset = 0) {
    return writeFloat(this, value, offset, float64, bytesOf64, big8);
  } as Write,
});
