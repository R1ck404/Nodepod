// util.types: what a value really is, not what it says it is.

import { isModuleNamespace } from "../helpers/module-namespace.js";
import { isA, kindOf, typedArrayName } from "../helpers/value-kinds.js";
import { Buffer } from "./buffer.js";
import { KeyObject } from "./crypto.js";

type Check = (value: unknown) => boolean;

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

const really = (name: string): Check => (value) => isObject(value) && isA(name, value);
const hasKind = (...kinds: string[]): Check => (value) => kinds.includes(kindOf(value));
const typedArray = (name: string): Check => (value) => typedArrayName(value) === name;

const mapIterator = Object.getPrototypeOf(new Map()[Symbol.iterator]());
const setIterator = Object.getPrototypeOf(new Set()[Symbol.iterator]());
const isIteratorOf = (iterator: object): Check => (value) =>
  isObject(value) && value !== iterator && Object.getPrototypeOf(value) === iterator;

const isArrayBuffer = really("ArrayBuffer") as (value: unknown) => value is ArrayBuffer;
const isSharedArrayBuffer = really("SharedArrayBuffer");
const isNumberObject = really("Number");
const isStringObject = really("String");
const isBooleanObject = really("Boolean");
const isBigIntObject = really("BigInt");
const isSymbolObject = really("Symbol");

const isErrorObject = (Error as { isError?: Check }).isError ?? ((value) => value instanceof Error || kindOf(value) === "Error");
const isNativeError = (value: unknown): value is Error => isErrorObject(value);

export const types = {
  isArgumentsObject: (value: unknown): boolean =>
    isObject(value) && !(Symbol.toStringTag in value) && kindOf(value) === "Arguments",
  // a pointer of a native addon: there are none here
  isExternal: (_value: unknown): boolean => false,
  // nothing tells a proxy from what is behind it
  isProxy: (_value: unknown): boolean => false,

  isDate: really("Date") as (value: unknown) => value is Date,
  isRegExp: really("RegExp") as (value: unknown) => value is RegExp,
  isNativeError,
  isError: isNativeError,
  isPromise: hasKind("Promise") as (value: unknown) => value is Promise<unknown>,
  isMap: really("Map") as (value: unknown) => value is Map<unknown, unknown>,
  isSet: really("Set") as (value: unknown) => value is Set<unknown>,
  isWeakMap: really("WeakMap"),
  isWeakSet: really("WeakSet"),
  isMapIterator: isIteratorOf(mapIterator),
  isSetIterator: isIteratorOf(setIterator),
  isModuleNamespaceObject: (value: unknown): boolean => isModuleNamespace(value) || kindOf(value) === "Module",

  isAsyncFunction: hasKind("AsyncFunction", "AsyncGeneratorFunction"),
  isGeneratorFunction: hasKind("GeneratorFunction", "AsyncGeneratorFunction"),
  isGeneratorObject: hasKind("Generator", "AsyncGenerator"),

  isNumberObject,
  isStringObject,
  isBooleanObject,
  isBigIntObject,
  isSymbolObject,
  isBoxedPrimitive: (value: unknown): boolean =>
    isNumberObject(value) || isStringObject(value) || isBooleanObject(value) || isBigIntObject(value) || isSymbolObject(value),

  isArrayBuffer,
  isSharedArrayBuffer,
  isAnyArrayBuffer: (value: unknown): boolean => isArrayBuffer(value) || isSharedArrayBuffer(value),
  isArrayBufferView: (value: unknown): value is ArrayBufferView => ArrayBuffer.isView(value),
  isDataView: (value: unknown): value is DataView => ArrayBuffer.isView(value) && typedArrayName(value) === undefined,
  isTypedArray: (value: unknown): value is ArrayBufferView => typedArrayName(value) !== undefined,
  isUint8Array: typedArray("Uint8Array") as (value: unknown) => value is Uint8Array,
  isUint8ClampedArray: typedArray("Uint8ClampedArray"),
  isUint16Array: typedArray("Uint16Array"),
  isUint32Array: typedArray("Uint32Array"),
  isInt8Array: typedArray("Int8Array"),
  isInt16Array: typedArray("Int16Array"),
  isInt32Array: typedArray("Int32Array"),
  isFloat16Array: typedArray("Float16Array"),
  isFloat32Array: typedArray("Float32Array"),
  isFloat64Array: typedArray("Float64Array"),
  isBigInt64Array: typedArray("BigInt64Array"),
  isBigUint64Array: typedArray("BigUint64Array"),
  isBuffer: (value: unknown): boolean => Buffer.isBuffer(value),

  isKeyObject: (value: unknown): boolean => value instanceof (KeyObject as unknown as Function),
  isCryptoKey: (value: unknown): boolean => typeof CryptoKey !== "undefined" && value instanceof CryptoKey,
};
