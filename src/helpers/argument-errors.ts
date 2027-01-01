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

export function nodeError<E extends Error>(
  Type: new (message: string) => E,
  code: string,
  message: string,
): E & { code: string } {
  return Object.assign(new Type(message), { code });
}

/**
 * `expected` as in "of type string" or "an instance of EventEmitter". A name
 * with a dot is that of a property, as in "options.signal".
 */
export function invalidArgType(name: string, expected: string, value: unknown): TypeError & { code: string } {
  return nodeError(
    TypeError,
    "ERR_INVALID_ARG_TYPE",
    `The "${name}" ${name.includes(".") ? "property" : "argument"} must be ${expected}. Received ${received(value)}`,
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

export function requireFunction(value: unknown, name: string): asserts value is (...args: any[]) => any {
  if (typeof value !== "function") throw invalidArgType(name, "of type function", value);
}

export function requireString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string") throw invalidArgType(name, "of type string", value);
}

export function requireObject(value: unknown, name: string): asserts value is object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalidArgType(name, "of type object", value);
}

/** An AbortSignal, or nothing. */
export function requireSignal(value: unknown, name: string): asserts value is AbortSignal | undefined {
  if (value !== undefined && (value === null || typeof value !== "object" || !("aborted" in value))) {
    throw invalidArgType(name, "an instance of AbortSignal", value);
  }
}

/** An integer between `min` and `max`, both included. */
export function requireInteger(value: unknown, name: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== "number") throw invalidArgType(name, "of type number", value);
  const range = Number.isInteger(value)
    ? value < min || value > max ? `>= ${min} && <= ${max}` : null
    : "an integer";
  if (range) {
    throw nodeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "${name}" is out of range. It must be ${range}. Received ${inspect(value)}`);
  }
}
