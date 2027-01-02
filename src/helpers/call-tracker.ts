// assert.CallTracker: counts the calls of functions and reports those called
// more or less often than expected.

import { nodeError, requireInteger } from "./argument-errors.js";
import { withName } from "./class-names.js";
import { inspect } from "../polyfills/inspect.js";

export interface Call {
  thisArg: unknown;
  arguments: unknown[];
}

export interface Tracked {
  calls: Call[];
  expected: number;
  name: string;
  stack: Error;
}

export interface CallReport {
  message: string;
  actual: number;
  expected: number;
  operator: string;
  stack: object;
}

export function makeCallTracker(AssertionError: new (info: { message: string; details: CallReport[] }) => Error) {
  class CallTracker {
    #all: Tracked[] = [];
    #byFunction = new WeakMap<object, Tracked>();

    #find(tracked: unknown): Tracked {
      const found = this.#byFunction.get(tracked as object);
      if (!found) {
        throw nodeError(
          TypeError,
          "ERR_INVALID_ARG_VALUE",
          `The argument 'tracked' is not a tracked function. Received ${inspect(tracked)}`,
        );
      }
      return found;
    }

    calls(fn?: number | ((...args: any[]) => unknown), expected = 1): (...args: any[]) => unknown {
      if (typeof fn === "number") expected = fn;
      const target = typeof fn === "function" ? fn : Function.prototype;
      requireInteger(expected, "expected", 1, 2 ** 32 - 1);
      const tracked: Tracked = { calls: [], expected, name: target.name || "calls", stack: new Error() };
      const wrapped = new Proxy(target as (...args: any[]) => unknown, {
        apply(callee, thisArg, args) {
          tracked.calls.push(Object.freeze({ thisArg, arguments: Object.freeze([...args]) as unknown[] }));
          return Reflect.apply(callee, thisArg, args);
        },
      });
      this.#all.push(tracked);
      this.#byFunction.set(wrapped, tracked);
      return wrapped;
    }

    getCalls(tracked: unknown): readonly Call[] {
      return Object.freeze([...this.#find(tracked).calls]);
    }

    reset(tracked?: unknown): void {
      for (const each of tracked === undefined ? this.#all : [this.#find(tracked)]) each.calls = [];
    }

    report(): CallReport[] {
      return this.#all
        .filter(({ calls, expected }) => calls.length !== expected)
        .map(({ calls, expected, name, stack }) => ({
          message: `Expected the ${name} function to be executed ${expected} time(s) but was executed ${calls.length} time(s).`,
          actual: calls.length,
          expected,
          operator: name,
          stack,
        }));
    }

    verify(): void {
      const reports = this.report();
      if (reports.length === 0) return;
      throw new AssertionError({
        message: reports.length === 1 ? reports[0].message : "Functions were not called the expected number of times",
        details: reports,
      });
    }
  }
  return withName("CallTracker", CallTracker);
}
