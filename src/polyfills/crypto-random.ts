// Random bytes, numbers and primes: Node's lib/internal/crypto/random.js.
//
// Copyright Joyent, Inc. and other Node contributors. MIT licence.

import {
  invalidArgType,
  nativeError,
  outOfRange,
  requireBoolean,
  requireFunction,
  requireInteger,
  requireNumber,
  requireObject,
} from "../helpers/argument-errors.js";
import { isShared } from "../helpers/byte-encoding.js";
import { opensslError } from "../helpers/crypto/errors.js";
import { isPrime, makePrime, randomBytes as newRandomBytes, toBytes, toNumber } from "../helpers/crypto/numbers.js";
import { Buffer } from "./buffer.js";
import { type Bytes, type Callback, callLater, isBuffer, toBuffer, viewOf } from "./crypto-common.js";

const INT32_MAX = 2 ** 31 - 1;
const EMPTY = Object.freeze({});

/* ------------------------------------------------------------------ */
/*  Bytes                                                              */
/* ------------------------------------------------------------------ */

function byteCount(size: unknown): number {
  requireNumber(size, "size");
  if (!(size >= 0 && size <= INT32_MAX)) throw outOfRange("size", `>= 0 && <= ${INT32_MAX}`, size);
  return size >>> 0;
}

export function randomBytes(size: number): Buffer;
export function randomBytes(size: number, callback: Callback<[Buffer]>): void;
export function randomBytes(size: number, callback?: Callback<[Buffer]>): Buffer | void {
  const count = byteCount(size);
  if (callback === undefined) return toBuffer(newRandomBytes(count));
  requireFunction(callback, "callback");
  if (count === 0) callback(null, Buffer.alloc(0));
  else callLater(() => toBuffer(newRandomBytes(count)), callback as never);
}

/** The bytes that are to be filled. Offset and size count elements. */
function pieceOf(target: Bytes, offset: unknown, size: unknown): Uint8Array {
  if (!isBuffer(target) && !ArrayBuffer.isView(target)) {
    throw invalidArgType("buf", "an instance of ArrayBuffer or ArrayBufferView", target);
  }
  const bytes = viewOf(target);
  const width = (target as Uint8Array).BYTES_PER_ELEMENT || 1;
  requireNumber(offset, "offset");
  const start = offset * width;
  if (!(start >= 0 && start <= bytes.length)) throw outOfRange("offset", `>= 0 && <= ${bytes.length}`, start);
  if (size === undefined) return bytes.subarray(start);
  requireNumber(size, "size");
  const count = byteCount(size * width);
  if (count + (start >>> 0) > bytes.length) {
    throw outOfRange("size + offset", `<= ${bytes.length}`, count + (start >>> 0));
  }
  return bytes.subarray(start >>> 0, (start >>> 0) + count);
}

function fill(bytes: Uint8Array): void {
  if (bytes.length <= 65536 && !isShared(bytes)) crypto.getRandomValues(bytes as Uint8Array<ArrayBuffer>);
  else bytes.set(newRandomBytes(bytes.length));
}

export function randomFillSync<T extends Bytes>(buf: T, offset = 0, size?: number): T {
  fill(pieceOf(buf, offset, size));
  return buf;
}

export function randomFill<T extends Bytes>(buf: T, callback: Callback<[T]>): void;
export function randomFill<T extends Bytes>(buf: T, offset: number, callback: Callback<[T]>): void;
export function randomFill<T extends Bytes>(buf: T, offset: number, size: number, callback: Callback<[T]>): void;
export function randomFill(buf: Bytes, offset?: unknown, size?: unknown, callback?: unknown): void {
  if (isBuffer(buf) || ArrayBuffer.isView(buf)) {
    if (typeof offset === "function") [offset, size, callback] = [0, undefined, offset];
    else if (typeof size === "function") [size, callback] = [undefined, size];
    else requireFunction(callback, "callback");
  }
  const bytes = pieceOf(buf, offset, size);
  const done = callback as Callback<[Bytes]>;
  if (bytes.length === 0) {
    done(null, buf);
    return;
  }
  callLater(() => {
    fill(bytes);
    return buf;
  }, done as never);
}

export function getRandomValues<T extends ArrayBufferView>(data: T): T {
  if (!ArrayBuffer.isView(data) || data instanceof DataView || /^Float/.test(data.constructor.name)) {
    throw new DOMException("The data argument must be an integer-type TypedArray", "TypeMismatchError");
  }
  if (data.byteLength > 65536) {
    throw new DOMException("The requested length exceeds 65,536 bytes", "QuotaExceededError");
  }
  fill(viewOf(data));
  return data;
}

/* ------------------------------------------------------------------ */
/*  Numbers and names                                                  */
/* ------------------------------------------------------------------ */

const RANDOM_MAX = 0xffff_ffff_ffff;
// 48 bits each, as asking for a few bytes at a time is slow
const numbers = new DataView(new ArrayBuffer(6 * 1024));
let nextNumber = numbers.byteLength;

function random48(): number {
  if (nextNumber === numbers.byteLength) {
    fill(viewOf(numbers));
    nextNumber = 0;
  }
  const value = numbers.getUint16(nextNumber) * 2 ** 32 + numbers.getUint32(nextNumber + 2);
  nextNumber += 6;
  return value;
}

export function randomInt(max: number): number;
export function randomInt(min: number, max: number): number;
export function randomInt(max: number, callback: Callback<[number]>): void;
export function randomInt(min: number, max: number, callback: Callback<[number]>): void;
export function randomInt(min: unknown, max?: unknown, callback?: unknown): number | void {
  const hasNoMin = max === undefined || typeof max === "function";
  if (hasNoMin) [min, max, callback] = [0, min, max];
  if (callback !== undefined) requireFunction(callback, "callback");
  const requireSafe = (value: unknown, name: string): number => {
    if (Number.isSafeInteger(value)) return value as number;
    throw invalidArgType(name, "a safe integer", value);
  };
  const from = requireSafe(min, "min");
  const to = requireSafe(max, "max");
  if (to <= from) throw outOfRange("max", `greater than the value of "min" (${from})`, to);
  const range = to - from;
  if (!(range <= RANDOM_MAX)) throw outOfRange(hasNoMin ? "max" : "max - min", `<= ${RANDOM_MAX}`, range);
  // (the last numbers would make the first ones likelier)
  const limit = RANDOM_MAX - (RANDOM_MAX % range);
  let value: number;
  do value = random48();
  while (value >= limit);
  const result = (value % range) + from;
  if (callback === undefined) return result;
  callLater(() => result, (_error, number) => (callback as Callback<[number]>)(undefined, number!));
}

export function randomUUID(options?: { disableEntropyCache?: boolean }): string {
  if (options !== undefined) {
    requireObject(options, "options");
    requireBoolean(options.disableEntropyCache ?? false, "options.disableEntropyCache");
  }
  return crypto.randomUUID();
}

/* ------------------------------------------------------------------ */
/*  Primes                                                             */
/* ------------------------------------------------------------------ */

type Large = Bytes | bigint;

/** The longest number that OpenSSL takes. */
const MAX_NUMBER_BYTES = 67_108_856;

function largeNumber(value: unknown, name: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw outOfRange(name, ">= 0", value);
    return value;
  }
  if (isBuffer(value) || ArrayBuffer.isView(value)) {
    if (value.byteLength > MAX_NUMBER_BYTES) throw opensslError("01800072", "bignum", "bignum too long");
    return toNumber(viewOf(value as Bytes));
  }
  throw invalidArgType(name, "of type bigint or an instance of ArrayBuffer, TypedArray, Buffer, or DataView", value);
}

interface PrimeOptions {
  add?: Large;
  rem?: Large;
  safe?: boolean;
  bigint?: boolean;
}

function preparePrime(size: number, options: PrimeOptions): () => ArrayBuffer | bigint {
  requireObject(options, "options");
  const { safe = false, bigint = false } = options;
  requireBoolean(safe, "options.safe");
  requireBoolean(bigint, "options.bigint");
  const add = options.add === undefined ? undefined : largeNumber(options.add, "options.add");
  const rem = options.rem === undefined ? undefined : largeNumber(options.rem, "options.rem");
  if (add !== undefined) {
    // (or there is no such prime, and OpenSSL would look for it forever)
    if (add >> BigInt(size) !== 0n) throw nativeError(RangeError, "ERR_OUT_OF_RANGE", "invalid options.add");
    if (rem !== undefined && add <= rem) throw nativeError(RangeError, "ERR_OUT_OF_RANGE", "invalid options.rem");
  }
  return () => {
    if (size < 2) throw new Error("error:01800076:bignum routines::bits too small");
    if (add === 0n) throw new Error("error:01800067:bignum routines::div by zero");
    const prime = makePrime(size, { safe, add, rem: add === undefined ? undefined : rem });
    return bigint ? prime : (toBytes(prime, Math.ceil(size / 8)).buffer as ArrayBuffer);
  };
}

export function generatePrimeSync(size: number, options: PrimeOptions = EMPTY): ArrayBuffer | bigint {
  requireInteger(size, "size", 1, INT32_MAX);
  return preparePrime(size, options)();
}

type PrimeCallback = Callback<[ArrayBuffer | bigint]>;

export function generatePrime(size: number, callback: PrimeCallback): void;
export function generatePrime(size: number, options: PrimeOptions, callback: PrimeCallback): void;
export function generatePrime(size: number, options: unknown, callback?: unknown): void {
  requireInteger(size, "size", 1, INT32_MAX);
  if (typeof options === "function") [options, callback] = [EMPTY, options];
  requireFunction(callback, "callback");
  callLater(preparePrime(size, options as PrimeOptions), (error, prime) =>
    error ? callback(error) : callback(undefined, prime),
  );
}

export interface CheckOptions {
  checks?: number;
}

function prepareCheck(value: bigint, options: CheckOptions): () => boolean {
  requireObject(options, "options");
  const { checks = 0 } = options;
  requireInteger(checks, "options.checks", 0, INT32_MAX);
  return () => isPrime(value, checks);
}

export function checkPrimeSync(candidate: Large, options: CheckOptions = EMPTY): boolean {
  return prepareCheck(largeNumber(candidate, "candidate"), options)();
}

export function checkPrime(candidate: Large, callback: Callback<[boolean]>): void;
export function checkPrime(candidate: Large, options: CheckOptions, callback: Callback<[boolean]>): void;
export function checkPrime(candidate: Large, options: unknown = EMPTY, callback?: unknown): void {
  const value = largeNumber(candidate, "candidate");
  if (typeof options === "function") [options, callback] = [EMPTY, options];
  requireFunction(callback, "callback");
  callLater(prepareCheck(value, options as CheckOptions), (error, result) => callback(error ?? undefined, result));
}
