// What kind of object a value really is, whatever its prototype or tag says.

/** What Object.prototype.toString calls it. */
export const kindOf = (value: unknown): string => Object.prototype.toString.call(value).slice(8, -1);

type Probe = (value: unknown) => unknown;

const method =
  (method: Function, ...args: unknown[]): Probe =>
  (value) => method.call(value, ...args);
const getter = (prototype: object | undefined, name: PropertyKey): Probe =>
  method((prototype && Object.getOwnPropertyDescriptor(prototype, name)?.get) ?? fail);

function fail(): never {
  throw new TypeError("not supported here");
}

/** The class of a typed array, undefined for anything else. */
export const typedArrayName = getter(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag) as (
  value: unknown,
) => string | undefined;

const regExpSource = getter(RegExp.prototype, "source");

/** What an object of each kind holds. Each throws for a value that isn't one, whatever its prototype says. */
export const PROBES: Record<string, Probe> = {
  Map: getter(Map.prototype, "size"),
  Set: getter(Set.prototype, "size"),
  WeakMap: method(WeakMap.prototype.has, {}),
  WeakSet: method(WeakSet.prototype.has, {}),
  Date: method(Date.prototype.getTime),
  RegExp: (value) => (value === RegExp.prototype ? fail() : regExpSource(value)),
  ArrayBuffer: getter(ArrayBuffer.prototype, "byteLength"),
  SharedArrayBuffer: getter(globalThis.SharedArrayBuffer?.prototype, "byteLength"),
  Number: method(Number.prototype.valueOf),
  String: method(String.prototype.valueOf),
  Boolean: method(Boolean.prototype.valueOf),
  BigInt: method(BigInt.prototype.valueOf),
  Symbol: method(Symbol.prototype.valueOf),
};

/**
 * Whether the value really is a `name`. Only values that may be one are
 * tried, as throwing is slow: those that inherit from it or say they are one,
 * and those without a prototype to tell.
 */
export function isA(name: string, value: object, kind = kindOf(value), noPrototype = false): boolean {
  if (!noPrototype && kind !== name) {
    const type = (globalThis as any)[name];
    if (typeof type !== "function" || !isInstance(value, type)) return false;
  }
  try {
    PROBES[name](value);
    return true;
  } catch {
    return false;
  }
}

export function isInstance(value: unknown, type: Function): boolean {
  try {
    return value instanceof type;
  } catch {
    return false;
  }
}
