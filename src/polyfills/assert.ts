// node:assert. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { invalidArgType, invalidArgValue, nodeError, received, requireFunction } from "../helpers/argument-errors.js";
import { AssertionError, type AssertionErrorOptions } from "../helpers/assertion-error.js";
import { makeCallTracker } from "../helpers/call-tracker.js";
import { withName } from "../helpers/class-names.js";
import { isDeepEqual, isDeepStrictEqual, isPartialStrictEqual } from "../helpers/deep-equal.js";
import { inspect } from "./inspect.js";
import { deprecate } from "./util.js";
import { types } from "./util-types.js";

export { AssertionError };

export interface AssertOptions {
  /** Whether equal() is strictEqual(), and so on. */
  strict?: boolean;
  diff?: "simple" | "full";
}

const OPTIONS = Symbol("options");
/** An Assert with options of its own, or anything else for the usual ones. */
type Self = { [OPTIONS]?: AssertOptions } | undefined;
type Message = string | Error;
/** What an error should be: all it is given as is compared. */
type Expected = RegExp | Error | Record<string, unknown> | ((error: any) => boolean) | (new (...args: any[]) => unknown);

const isError = (value: unknown): value is Error => types.isNativeError(value) || value instanceof Error;

function fail(self: Self, info: AssertionErrorOptions): never {
  if (info.message instanceof Error) throw info.message;
  throw new AssertionError({ ...info, diff: self?.[OPTIONS]?.diff });
}

/** With a message that may not be the caller's own. */
function failWith(self: Self, info: AssertionErrorOptions, isGenerated: boolean): never {
  const error = new AssertionError({ ...info, diff: self?.[OPTIONS]?.diff });
  error.generatedMessage = isGenerated;
  throw error;
}

/* ---------- two values ---------- */

type Check = (actual: unknown, expected: unknown, message?: Message) => void;

function comparison(name: string, operator: string, passes: (actual: any, expected: any) => boolean): Check {
  return withName(name, function check(this: Self, actual: unknown, expected: unknown, message?: Message): void {
    if (arguments.length < 2) {
      throw nodeError(TypeError, "ERR_MISSING_ARGS", 'The "actual" and "expected" arguments must be specified');
    }
    if (!passes(actual, expected)) fail(this, { actual, expected, message, operator, stackStartFn: check });
  });
}

const isLooselyEqual = (a: unknown, b: unknown): boolean => a == b || (Number.isNaN(a) && Number.isNaN(b));

/* ---------- a value that should be true ---------- */

function requireTruth(check: Function, count: number, value: unknown, message?: unknown): void {
  if (value) return;
  if (count > 0 && isError(message)) throw message;
  const text = count === 0 ? "No value argument passed to `assert.ok()`" : message;
  const info = { actual: value, expected: true, message: text, operator: "==", stackStartFn: check };
  failWith(undefined, info, message == null);
}

/* ---------- an error ---------- */

const NO_ERROR = Symbol("no error");

function errorOf(fn: () => unknown): unknown {
  requireFunction(fn, "fn");
  try {
    fn();
  } catch (error) {
    return error;
  }
  return NO_ERROR;
}

const isPromise = (value: any): value is Promise<unknown> =>
  types.isPromise(value) ||
  (value !== null && typeof value === "object" && typeof value.then === "function" && typeof value.catch === "function");

async function rejectionOf(source: unknown): Promise<unknown> {
  let promise = source;
  if (typeof source === "function") {
    promise = source();
    if (!isPromise(promise)) {
      throw nodeError(
        TypeError,
        "ERR_INVALID_RETURN_VALUE",
        `Expected instance of Promise to be returned from the "promiseFn" function but got ${received(promise)}.`,
      );
    }
  } else if (!isPromise(source)) {
    throw invalidArgType("promiseFn", "of type function or an instance of Promise", source);
  }
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return NO_ERROR;
}

const matches = (pattern: unknown, text: unknown): boolean =>
  typeof text === "string" && types.isRegExp(pattern) && pattern.exec(text) !== null;

/** Whether this is a class of errors, rather than a function that checks one. */
const isErrorClass = (value: Function): boolean => Object.prototype.isPrototypeOf.call(Error, value);

// (arrow functions have no prototype, and can't be used with instanceof)
const isInstance = (value: unknown, type: Function): boolean => type.prototype !== undefined && value instanceof type;

/** The properties of an error that are compared: a part of it, and what was expected. */
function pick(source: any, keys: string[], actual?: any): object {
  // (named as the class Node has for this, as the message shows it)
  const picked: Record<string, unknown> = new Comparison();
  for (const key of keys) {
    if (key in source) picked[key] = matches(source[key], actual?.[key]) ? actual[key] : source[key];
  }
  return picked;
}
class Comparison {
  [key: string]: unknown;
}
withName("Comparison", Comparison);

function requireProperties(self: Self, actual: any, expected: any, message: unknown, check: Function): void {
  const keys = Object.keys(expected);
  if (expected instanceof Error) keys.push("name", "message");
  else if (keys.length === 0) throw invalidArgValue("error", expected, "may not be an empty object");
  for (const key of keys) {
    if (matches(expected[key], actual[key])) continue;
    if (key in actual && isDeepStrictEqual(actual[key], expected[key])) continue;
    if (message) fail(self, { actual, expected, message, operator: check.name, stackStartFn: check });
    const error = new AssertionError({
      actual: pick(actual, keys),
      expected: pick(expected, keys, actual),
      operator: "deepStrictEqual",
      stackStartFn: check,
      diff: self?.[OPTIONS]?.diff,
    });
    throw Object.assign(error, { actual, expected, operator: check.name });
  }
}

/** What is wrong with an error, or undefined when it is as expected. */
function mismatch(actual: any, expected: RegExp | Function): string | undefined {
  if (typeof expected !== "function") {
    const text = String(actual);
    if (matches(expected, text)) return undefined;
    return `The input did not match the regular expression ${inspect(expected)}. Input:\n\n${inspect(text)}\n`;
  }
  if (isInstance(actual, expected)) return undefined;
  if (isErrorClass(expected)) {
    const start = `The error is expected to be an instance of "${expected.name}". Received `;
    if (!isError(actual)) return `${start}"${inspect(actual, { depth: -1 })}"`;
    const name = actual.constructor?.name || actual.name;
    const what = name === expected.name ? "an error with identical name but a different prototype." : `"${name}"`;
    return start + what + (actual.message ? `\n\nError message:\n\n${actual.message}` : "");
  }
  const result = Reflect.apply(expected, {}, [actual]);
  if (result === true) return undefined;
  return (
    `The ${expected.name ? `"${expected.name}" ` : ""}validation function is expected to return "true". Received ${inspect(result)}` +
    (isError(actual) ? `\n\nCaught error:\n\n${actual}` : "")
  );
}

function requireError(self: Self, check: Function, actual: any, rest: [expected?: unknown, message?: Message]): void {
  let [expected, message] = rest as [any, Message | undefined];
  const isText = typeof expected === "string";
  if (isText ? rest.length > 1 : expected != null && typeof expected !== "object" && typeof expected !== "function") {
    throw invalidArgType("error", "of type function or an instance of Error, RegExp, or Object", expected);
  }
  if (isText) {
    // (probably meant as the message of the error)
    const isObject = typeof actual === "object" && actual !== null;
    if ((isObject ? actual.message : actual) === expected) {
      throw nodeError(
        TypeError,
        "ERR_AMBIGUOUS_ARGUMENT",
        `The "error/message" argument is ambiguous. The error ${isObject ? "message " : ""}"${expected}" is identical to the message.`,
      );
    }
    message = expected;
    expected = undefined;
  }

  if (actual === NO_ERROR) {
    const details = (expected?.name ? ` (${expected.name})` : "") + (message ? `: ${message}` : ".");
    const kind = check === methods.rejects ? "rejection" : "exception";
    fail(self, { expected, operator: check.name, message: `Missing expected ${kind}${details}`, stackStartFn: check });
  }
  if (!expected) return;
  if (typeof expected !== "function" && !types.isRegExp(expected)) {
    if (typeof actual === "object" && actual !== null) return requireProperties(self, actual, expected, message, check);
    const info = { actual, expected, message, operator: "deepStrictEqual", stackStartFn: check, diff: self?.[OPTIONS]?.diff };
    throw Object.assign(new AssertionError(info), { operator: check.name });
  }
  const problem = mismatch(actual, expected);
  if (problem === undefined) return;
  failWith(self, { actual, expected, message: message || problem, operator: check.name, stackStartFn: check }, !message);
}

function requireNoError(self: Self, check: Function, actual: any, rest: [expected?: unknown, message?: Message]): void {
  if (actual === NO_ERROR) return;
  let [expected, message] = rest as [any, Message | undefined];
  if (typeof expected === "string") [expected, message] = [undefined, expected];
  if (expected && typeof expected !== "function" && !types.isRegExp(expected)) {
    throw invalidArgType("expected", "of type function or an instance of RegExp", expected);
  }
  if (expected && mismatch(actual, expected) !== undefined) throw actual;
  const kind = check === methods.doesNotReject ? "rejection" : "exception";
  fail(self, {
    actual,
    expected,
    operator: check.name,
    message: `Got unwanted ${kind}${message ? `: ${message}` : "."}\nActual message: "${actual?.message}"`,
    stackStartFn: check,
  });
}

/* ---------- a text ---------- */

function requireMatch(self: Self, check: Function, text: unknown, pattern: RegExp, message: Message | undefined, wanted: boolean): void {
  if (!types.isRegExp(pattern)) throw invalidArgType("regexp", "an instance of RegExp", pattern);
  if (typeof text === "string" && matches(pattern, text) === wanted) return;
  if (message instanceof Error) throw message;
  const problem =
    typeof text !== "string"
      ? `The "string" argument must be of type string. Received type ${typeof text} (${inspect(text)})`
      : `The input ${wanted ? "did not" : "was expected to not"} match the regular expression ${inspect(pattern)}. Input:\n\n${inspect(text)}\n`;
  failWith(self, { actual: text, expected: pattern, message: message || problem, operator: check.name, stackStartFn: check }, !message);
}

/* ---------- the functions ---------- */

const warnAboutFail = deprecate(
  () => {},
  "assert.fail() with more than one argument is deprecated. Please use assert.strictEqual() instead or only pass a message.",
  "DEP0094",
);

/** With the frames of `stack` below those that lead to this check. */
function joinStacks(ownStack: string, stack: string): string {
  const start = stack.indexOf("\n    at");
  if (start === -1) return ownStack;
  const frames = stack.slice(start + 1).split("\n");
  let own = ownStack.split("\n");
  for (const frame of frames) {
    const at = own.indexOf(frame);
    if (at === -1) continue;
    own = own.slice(0, at);
    break;
  }
  return `${own.join("\n")}\n${frames.join("\n")}`;
}

const methods = {
  fail: function fail(this: Self, ...args: unknown[]): never {
    let [actual, expected, message, operator = "fail", stackStartFn] = args;
    const isGenerated = actual == null && args.length <= 1;
    if (isGenerated) message = "Failed";
    else if (args.length === 1) [actual, message] = [undefined, actual];
    else {
      warnAboutFail();
      if (args.length === 2) operator = "!=";
    }
    if (message instanceof Error) throw message;
    const info = { actual, expected, message, operator: operator as string, stackStartFn: (stackStartFn as Function) || methods.fail };
    failWith(this, info, !message || isGenerated);
  } as (actual?: unknown, expected?: unknown, message?: Message, operator?: string, stackStartFn?: Function) => never,
  equal: comparison("equal", "==", isLooselyEqual),
  notEqual: comparison("notEqual", "!=", (actual, expected) => !isLooselyEqual(actual, expected)),
  deepEqual: comparison("deepEqual", "deepEqual", isDeepEqual),
  notDeepEqual: comparison("notDeepEqual", "notDeepEqual", (actual, expected) => !isDeepEqual(actual, expected)),
  deepStrictEqual: comparison("deepStrictEqual", "deepStrictEqual", isDeepStrictEqual),
  notDeepStrictEqual: comparison("notDeepStrictEqual", "notDeepStrictEqual", (actual, expected) => !isDeepStrictEqual(actual, expected)),
  strictEqual: comparison("strictEqual", "strictEqual", Object.is),
  notStrictEqual: comparison("notStrictEqual", "notStrictEqual", (actual, expected) => !Object.is(actual, expected)),
  /** Passes when all that is in `expected` is in `actual`, which may have more. */
  partialDeepStrictEqual: comparison("partialDeepStrictEqual", "partialDeepStrictEqual", isPartialStrictEqual),
  match: function match(this: Self, text: unknown, pattern: RegExp, message?: Message): void {
    requireMatch(this, match, text, pattern, message, true);
  } as (text: string, pattern: RegExp, message?: Message) => void,
  doesNotMatch: function doesNotMatch(this: Self, text: unknown, pattern: RegExp, message?: Message): void {
    requireMatch(this, doesNotMatch, text, pattern, message, false);
  } as (text: string, pattern: RegExp, message?: Message) => void,
  throws: function throws(this: Self, fn: () => unknown, ...rest: [Expected | string, Message?]): void {
    requireError(this, throws, errorOf(fn), rest);
  } as (fn: () => unknown, expected?: Expected | string, message?: Message) => void,
  rejects: async function rejects(this: Self, source: unknown, ...rest: [Expected | string, Message?]): Promise<void> {
    requireError(this, rejects, await rejectionOf(source), rest);
  } as (source: Promise<unknown> | (() => Promise<unknown>), expected?: Expected | string, message?: Message) => Promise<void>,
  doesNotThrow: function doesNotThrow(this: Self, fn: () => unknown, ...rest: [Expected | string, Message?]): void {
    requireNoError(this, doesNotThrow, errorOf(fn), rest);
  } as (fn: () => unknown, expected?: Expected | string, message?: Message) => void,
  doesNotReject: async function doesNotReject(this: Self, source: unknown, ...rest: [Expected | string, Message?]): Promise<void> {
    requireNoError(this, doesNotReject, await rejectionOf(source), rest);
  } as (source: Promise<unknown> | (() => Promise<unknown>), expected?: Expected | string, message?: Message) => Promise<void>,
  ifError: function ifError(this: Self, value: any): void {
    if (value === null || value === undefined) return;
    const hasMessage = typeof value === "object" && typeof value.message === "string";
    const shown = hasMessage ? value.message || value.constructor?.name : inspect(value);
    const error = new AssertionError({
      actual: value,
      expected: null,
      operator: "ifError",
      message: `ifError got unwanted exception: ${shown ?? ""}`,
      stackStartFn: ifError,
      diff: this?.[OPTIONS]?.diff,
    });
    if (typeof value.stack === "string") error.stack = joinStacks(error.stack ?? "", value.stack);
    throw error;
  } as (value: unknown) => void,
};
for (const [name, method] of Object.entries(methods)) withName(name, method);

/** The assertions as an object, strict unless told otherwise. */
export const Assert = withName("Assert", function (this: any, options?: AssertOptions) {
  if (!new.target) {
    throw nodeError(TypeError, "ERR_CONSTRUCT_CALL_REQUIRED", "Class constructor Assert cannot be invoked without `new`");
  }
  const { strict = true, diff } = options ?? {};
  if (diff !== undefined && diff !== "simple" && diff !== "full") {
    throw invalidArgValue("options.diff", diff, "must be one of: 'simple', 'full'");
  }
  this.AssertionError = AssertionError;
  Object.defineProperty(this, OPTIONS, { value: { strict, diff } });
  if (strict) Object.assign(this, strictly(this));
} as unknown as new (options?: AssertOptions) => typeof methods & {
  AssertionError: typeof AssertionError;
  ok(value: unknown, message?: Message): asserts value;
});

const strictly = (from: typeof methods) => ({
  equal: from.strictEqual,
  deepEqual: from.deepStrictEqual,
  notEqual: from.notStrictEqual,
  notDeepEqual: from.notDeepStrictEqual,
});

Object.assign(Assert.prototype, {
  ok: function ok(...args: [unknown, Message?]): void {
    requireTruth(ok, args.length, ...args);
  },
  ...methods,
});

interface AssertFunction {
  (value: unknown, message?: Message): asserts value;
}
interface AssertModule extends AssertFunction {
  ok: AssertFunction;
}
type Rest = typeof methods & {
  AssertionError: typeof AssertionError;
  CallTracker: ReturnType<typeof makeCallTracker>;
  Assert: typeof Assert;
  strict: AssertModule & Rest;
};

const assert = withName("ok", function ok(...args: [unknown, Message?]): void {
  requireTruth(ok, args.length, ...args);
}) as unknown as AssertModule & Rest;
const strict = withName("strict", function strict(...args: [unknown, Message?]): void {
  requireTruth(strict, args.length, ...args);
}) as unknown as AssertModule & Rest;

const CallTracker = withName(
  "CallTracker",
  deprecate(makeCallTracker(AssertionError), "assert.CallTracker is deprecated.", "DEP0173"),
);

Object.assign(assert, { ok: assert, AssertionError, CallTracker, ...methods });
Object.assign(strict, assert, strictly(methods), { Assert, strict });
Object.assign(assert, { strict, Assert });

export default assert;
export { assert };
