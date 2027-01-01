// What assert.deepEqual, deepStrictEqual, partialDeepStrictEqual and
// util.isDeepStrictEqual call equal, by the rules of Node's
// lib/internal/util/comparisons.js (see THIRD-PARTY-NOTICES.md).

import { types } from "../polyfills/util-types.js";
import { kindOf, PROBES, typedArrayName } from "./value-kinds.js";

/**
 * loose: primitives compare with ==, and classes and symbols don't count.
 * partial: strict, but `a` may have more than `b`.
 */
type Mode = "strict" | "loose" | "partial";

const hasOwn = (object: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(object, key);
const isEnumerable = (object: object, key: PropertyKey): boolean =>
  Object.prototype.propertyIsEnumerable.call(object, key);
const isNaNValue = (value: unknown): boolean => value !== value;
const isErrorLike = (value: unknown): value is Error => types.isNativeError(value) || value instanceof Error;
const isPrimitive = (value: unknown): boolean => value === null || typeof value !== "object";

const BOXES = ["Number", "String", "Boolean", "BigInt", "Symbol"] as const;
const SPECIAL = [
  Array.isArray,
  types.isArrayBufferView,
  types.isSet,
  types.isMap,
  types.isDate,
  types.isRegExp,
  types.isAnyArrayBuffer,
  types.isBoxedPrimitive,
  isErrorLike,
];

const bytesOf = (view: ArrayBufferView): Uint8Array => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

/** Whether all of `b` is in `a`, in that order. */
function containsInOrder(a: ArrayLike<unknown>, b: ArrayLike<unknown>): boolean {
  let at = 0;
  for (let i = 0; i < b.length; i++) {
    while (at < a.length && !Object.is(a[at], b[i])) at++;
    if (at++ >= a.length) return false;
  }
  return true;
}

function sameItems(a: ArrayLike<unknown>, b: ArrayLike<unknown>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Enumerable own keys: for lists those that aren't an index. */
function keysOf(object: object, mode: Mode, isList: boolean): PropertyKey[] {
  let keys: PropertyKey[] = Object.keys(object);
  if (isList) {
    // the indices come first, in order
    let indices = 0;
    while (indices < keys.length && /^(0|[1-9]\d*)$/.test(keys[indices] as string) && Number(keys[indices]) < 2 ** 32 - 1) indices++;
    keys = keys.slice(indices);
  }
  if (mode !== "loose") {
    for (const key of Object.getOwnPropertySymbols(object)) if (isEnumerable(object, key)) keys.push(key);
  }
  return keys;
}

class Comparison {
  // the pairs being compared right now: meeting one again is a cycle
  #active = new Map<object, Set<object>>();

  constructor(readonly mode: Mode) {}

  equal(a: unknown, b: unknown): boolean {
    const { mode } = this;
    if (a === b) return a !== 0 || mode === "loose" || Object.is(a, b);
    if (isPrimitive(a) || isPrimitive(b)) {
      if (isNaNValue(a) && isNaNValue(b)) return true;
      return mode === "loose" && isPrimitive(a) && isPrimitive(b) && a == b;
    }
    return this.#objects(a as object, b as object);
  }

  #objects(a: object, b: object): boolean {
    const { mode } = this;
    if (mode === "strict") {
      const same =
        a.constructor !== undefined && !hasOwn(a, "constructor")
          ? a.constructor === b.constructor
          : Object.getPrototypeOf(a) === Object.getPrototypeOf(b);
      if (!same) return false;
    }
    const kind = kindOf(a);
    if (kind !== kindOf(b)) return false;
    const isPartial = mode === "partial";
    const isArray = Array.isArray(a);
    const isView = !isArray && ArrayBuffer.isView(a);

    if (isArray) {
      if (!Array.isArray(b) || (isPartial ? a.length < b.length : a.length !== b.length)) return false;
    } else if (kind === "Object") {
      // most of what is compared: nothing special about it
    } else if (isView) {
      if (!ArrayBuffer.isView(b) || !this.#views(a, b)) return false;
    } else if (types.isDate(a)) {
      // so invalid dates are never equal
      if (!types.isDate(b) || PROBES.Date(a) !== PROBES.Date(b)) return false;
    } else if (types.isRegExp(a)) {
      if (!types.isRegExp(b) || a.source !== b.source || a.flags !== b.flags || a.lastIndex !== b.lastIndex) return false;
    } else if (types.isSet(a) || types.isMap(a)) {
      const isSame = types.isSet(a) ? types.isSet(b) : types.isMap(b);
      if (!isSame) return false;
      const { size } = b as Set<unknown>;
      if (isPartial ? a.size < size : a.size !== size) return false;
    } else if (types.isAnyArrayBuffer(a)) {
      if (!types.isAnyArrayBuffer(b)) return false;
      const [left, right] = [new Uint8Array(a as ArrayBuffer), new Uint8Array(b as ArrayBuffer)];
      if (!(isPartial ? containsInOrder(left, right) : sameItems(left, right))) return false;
    } else if (isErrorLike(a)) {
      if (!isErrorLike(b) || !this.#errors(a, b)) return false;
    } else if (types.isBoxedPrimitive(a)) {
      const box = BOXES.find((name) => types[`is${name}Object`](a))!;
      if (!types[`is${box}Object`](b) || !Object.is(PROBES[box](a), PROBES[box](b))) return false;
    } else if (SPECIAL.some((is) => is(b))) {
      return false;
    } else if (a instanceof URL) {
      if (!(b instanceof URL) || a.href !== b.href) return false;
    } else if (types.isKeyObject(a)) {
      if (!types.isKeyObject(b) || !(a as unknown as { equals(other: unknown): boolean }).equals(b)) return false;
    } else if (types.isWeakMap(a) || types.isWeakSet(a)) {
      // no way to see what is in them
      return false;
    }

    const keys = keysOf(b, mode, isArray || isView);
    if (!isPartial && keys.length !== keysOf(a, mode, isArray || isView).length) return false;

    let others = this.#active.get(a);
    if (others?.has(b)) return true;
    if (!others) this.#active.set(a, (others = new Set()));
    others.add(b);
    let isEqual = keys.every((key) => isEnumerable(a, key) && this.equal((a as any)[key], (b as any)[key]));
    if (isEqual && isArray) isEqual = this.#arrays(a, b as unknown[]);
    else if (isEqual && kind !== "Object" && !isView) {
      if (types.isSet(a)) isEqual = this.#sets(a, b as Set<unknown>);
      else if (types.isMap(a)) isEqual = this.#maps(a, b as Map<unknown, unknown>);
    }
    if (others.size > 1) others.delete(b);
    else this.#active.delete(a);
    return isEqual;
  }

  #views(a: ArrayBufferView, b: ArrayBufferView): boolean {
    const name = typedArrayName(a);
    if (name !== typedArrayName(b)) return false;
    if (this.mode === "partial") return containsInOrder(bytesOf(a), bytesOf(b));
    // 0 and -0 differ in their bytes
    if (this.mode === "loose" && name?.startsWith("Float")) {
      return sameItems(a as unknown as ArrayLike<number>, b as unknown as ArrayLike<number>);
    }
    return sameItems(bytesOf(a), bytesOf(b));
  }

  /** What an error has without its being enumerable. The stack isn't compared. */
  #errors(a: Error, b: Error): boolean {
    const isPartial = this.mode === "partial";
    for (const name of ["message", "name", "cause", "errors"] as const) {
      const expected = (b as any)[name];
      if (isEnumerable(b, name)) continue;
      if (isPartial && (expected === undefined || (name === "message" && expected === ""))) continue;
      if (!this.equal((a as any)[name], expected)) return false;
    }
    return hasOwn(a, "cause") === hasOwn(b, "cause") || (isPartial && !hasOwn(b, "cause"));
  }

  #arrays(a: unknown[], b: unknown[]): boolean {
    if (this.mode !== "partial") {
      for (let i = 0; i < b.length; i++) {
        // not even loosely is undefined equal to null here, or to a hole
        if (a[i] === undefined || b[i] === undefined) {
          if (a[i] !== b[i] || hasOwn(a, i) !== hasOwn(b, i)) return false;
        } else if (!this.equal(a[i], b[i])) return false;
      }
      return true;
    }
    // all of b is in a, in that order; holes only match holes
    let at = 0;
    for (let i = 0; i < b.length; i++) {
      if (!(i in b)) continue;
      while (at < a.length && !(at in a && this.equal(a[at], b[i]))) at++;
      if (at++ >= a.length) return false;
    }
    return true;
  }

  /** Pairs each of `wanted` with one of `found` that matches it, and with no other. */
  #pairUp<A, B>(found: A[], wanted: B[], matches: (a: A, b: B) => boolean): boolean {
    if (this.mode === "strict") {
      // what matches one of them matches all that are equal to it
      return wanted.every((b) => {
        const at = found.findIndex((a) => matches(a, b));
        if (at !== -1) found.splice(at, 1);
        return at !== -1;
      });
    }
    // otherwise one may have to give up its match, for another it also matches
    const takenBy = new Map<A, B>();
    const pair = (b: B, tried: Set<A>): boolean =>
      found.some((a) => {
        if (tried.has(a) || !matches(a, b)) return false;
        tried.add(a);
        if (takenBy.has(a) && !pair(takenBy.get(a)!, tried)) return false;
        takenBy.set(a, b);
        return true;
      });
    return wanted.every((b) => pair(b, new Set()));
  }

  #sets(a: Set<unknown>, b: Set<unknown>): boolean {
    const wanted = [...b].filter((value) => !a.has(value));
    if (wanted.length === 0) return true;
    if (this.mode !== "loose" && wanted.some(isPrimitive)) return false;
    return this.#pairUp([...a].filter((value) => !b.has(value)), wanted, (x, y) => this.equal(x, y));
  }

  #maps(a: Map<unknown, unknown>, b: Map<unknown, unknown>): boolean {
    const isLoose = this.mode === "loose";
    // a primitive key is found by itself; objects are compared
    const isMatched = (key: unknown): boolean =>
      isPrimitive(key) && a.has(key) && b.has(key) && this.equal(a.get(key), b.get(key));
    const wanted = [...b].filter(([key]) => !isMatched(key));
    if (wanted.length === 0) return true;
    if (!isLoose && wanted.some(([key]) => isPrimitive(key))) return false;
    const found = [...a].filter(([key]) => !isMatched(key));
    return this.#pairUp(found, wanted, ([keyA, valueA], [keyB, valueB]) => this.equal(keyA, keyB) && this.equal(valueA, valueB));
  }
}

export const isDeepEqual = (a: unknown, b: unknown): boolean => new Comparison("loose").equal(a, b);
export const isDeepStrictEqual = (a: unknown, b: unknown): boolean => new Comparison("strict").equal(a, b);
/** Whether all that is in `expected` is in `actual`. */
export const isPartialStrictEqual = (actual: unknown, expected: unknown): boolean =>
  new Comparison("partial").equal(actual, expected);
