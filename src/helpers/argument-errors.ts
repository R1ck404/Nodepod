// The errors Node throws for arguments it can't use.

import { inspect } from "../polyfills/inspect.js";

/** What Node says it got: `type string ('a')`, `an instance of Map`, ... */
export function received(value: unknown): string {
  if (value == null) return String(value);
  if (typeof value === "function") return `function ${value.name}`;
  if (typeof value === "object") {
    const name = value.constructor?.name;
    return name ? `an instance of ${name}` : inspect(value, { depth: -1 });
  }
  const text = inspect(value, { colors: false });
  return `type ${typeof value} (${text.length > 28 ? `${text.slice(0, 25)}...` : text})`;
}

/** An error with a code, which its text has too: `TypeError [ERR_INVALID_ARG_TYPE]: The ...`. */
export function nodeError<E extends Error>(
  Type: new (message: string) => E,
  code: string,
  message: string,
): E & { code: string } {
  const error = new Type(message);
  const { name } = error;
  // (the stack takes the name of the moment)
  Object.defineProperty(error, "name", { value: `${name} [${code}]`, configurable: true });
  Error.captureStackTrace?.(error, nodeError);
  void error.stack;
  delete (error as { name?: string }).name;
  Object.defineProperty(error, "toString", {
    value(this: Error) {
      return `${this.name} [${code}]: ${this.message}`;
    },
    writable: true,
    configurable: true,
  });
  return Object.assign(error, { code });
}

/** One that Node doesn't make in JavaScript: its text doesn't show the code. */
export function nativeError<E extends Error>(
  Type: new (message: string) => E,
  code: string,
  message: string,
): E & { code: string } {
  const error = Object.assign(new Type(message), { code });
  Error.captureStackTrace?.(error, nativeError);
  return error;
}

/**
 * `expected` as in "of type string" or "an instance of EventEmitter". A name
 * with a dot is that of a property, as in "options.signal"; "first argument"
 * is not a name.
 */
export function invalidArgType(name: string, expected: string, value: unknown): TypeError & { code: string } {
  return nodeError(
    TypeError,
    "ERR_INVALID_ARG_TYPE",
    `The ${name.endsWith(" argument") ? name : `"${name}" ${name.includes(".") ? "property" : "argument"}`} must be ${expected}. Received ${received(value)}`,
  );
}

/** For a value of the right type that can't be used. */
export function invalidArgValue(name: string, value: unknown, reason = "is invalid"): TypeError & { code: string } {
  return nodeError(
    TypeError,
    "ERR_INVALID_ARG_VALUE",
    `The ${name.includes(".") ? "property" : "argument"} '${name}' ${reason}. Received ${inspect(value)}`,
  );
}

/** A number as Node shows it in a range error: 4_294_967_297, 5n. */
function shownNumber(value: unknown): string {
  const text = String(value);
  const isBig = typeof value === "bigint";
  const long = isBig ? value > 2n ** 32n || value < -(2n ** 32n) : Number.isInteger(value) && Math.abs(value as number) > 2 ** 32;
  if (!long) return isBig ? `${text}n` : inspect(value);
  return text.replace(/\B(?=(\d{3})+$)/g, "_") + (isBig ? "n" : "");
}

/** `range` as in "an integer" or ">= 0 && <= 255". */
export function outOfRange(name: string, range: string, value: unknown): RangeError & { code: string } {
  return nodeError(
    RangeError,
    "ERR_OUT_OF_RANGE",
    `The value of "${name}" is out of range. It must be ${range}. Received ${shownNumber(value)}`,
  );
}

export function requireFunction(value: unknown, name: string): asserts value is (...args: any[]) => any {
  if (typeof value !== "function") throw invalidArgType(name, "of type function", value);
}

export function requireString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string") throw invalidArgType(name, "of type string", value);
}

export function requireObject(value: unknown, name: string): asserts value is object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalidArgType(name, "of type object", value);
}

export function requireBoolean(value: unknown, name: string): asserts value is boolean {
  if (typeof value !== "boolean") throw invalidArgType(name, "of type boolean", value);
}

/** An AbortSignal, or nothing. */
export function requireSignal(value: unknown, name: string): asserts value is AbortSignal | undefined {
  if (value !== undefined && (value === null || typeof value !== "object" || !("aborted" in value))) {
    throw invalidArgType(name, "an instance of AbortSignal", value);
  }
}

/** How many milliseconds a timer waits: at most what the browser's can. */
export function requireDuration(value: unknown, name: string): number {
  if (typeof value !== "number") throw invalidArgType(name, "of type number", value);
  if (value < 0 || !Number.isFinite(value)) {
    throw outOfRange(name, "a non-negative finite number", value);
  }
  return Math.min(value, 0x7fffffff);
}

/** A number between `min` and `max`, as far as they are given. */
export function requireNumber(value: unknown, name: string, min?: number, max?: number): asserts value is number {
  if (typeof value !== "number") throw invalidArgType(name, "of type number", value);
  if (min === undefined && max === undefined) return;
  if ((min !== undefined && value < min) || (max !== undefined && value > max) || Number.isNaN(value)) {
    const range = [min !== undefined && `>= ${min}`, max !== undefined && `<= ${max}`].filter(Boolean).join(" && ");
    throw outOfRange(name, range, value);
  }
}

/** An integer between `min` and `max`, both included. */
export function requireInteger(value: unknown, name: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== "number") throw invalidArgType(name, "of type number", value);
  const range = Number.isInteger(value)
    ? value < min || value > max ? `>= ${min} && <= ${max}` : null
    : "an integer";
  if (range) throw outOfRange(name, range, value);
}
