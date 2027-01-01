// readable.map(), .filter(), .toArray() and the other helpers of a Readable.
// Follows Node's lib/internal/streams/operators.js.

import { nodeError, requireFunction, requireInteger, requireObject, requireSignal } from "./argument-errors.js";
import { abortError, onAbort } from "./stream-checks.js";

type Source = AsyncIterable<any>;
interface Options {
  signal?: AbortSignal;
  /** how many calls can run at the same time */
  concurrency?: number;
  /** how many results can wait until they are read */
  highWaterMark?: number;
}
type Mapper = (value: any, options: { signal: AbortSignal }) => unknown;

function requireOptions(options: Options | null | undefined): void {
  if (options == null) return;
  requireObject(options, "options");
  if (options.signal != null) requireSignal(options.signal, "options.signal");
}

const throwIfAborted = (options: Options | null | undefined): void => {
  if (options?.signal?.aborted) throw abortError();
};

const SKIPPED = Symbol("skipped");
const END = Symbol("end");

export function map(this: Source, fn: Mapper, options?: Options): AsyncGenerator<unknown> {
  requireFunction(fn, "fn");
  requireOptions(options);
  const concurrency = Math.floor(options?.concurrency ?? 1);
  const room = Math.floor(options?.highWaterMark ?? concurrency - 1);
  requireInteger(concurrency, "options.concurrency", 1);
  requireInteger(room, "options.highWaterMark", 0);
  return mapConcurrently(this, fn, concurrency, room + concurrency, options?.signal);
}

async function* mapConcurrently(
  source: Source,
  fn: Mapper,
  concurrency: number,
  limit: number,
  outerSignal: AbortSignal | undefined,
): AsyncGenerator<unknown> {
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort(outerSignal!.reason);
  const stopWatching = outerSignal ? onAbort(outerSignal, abort) : undefined;
  if (outerSignal?.aborted) abort();

  // the results, in the order of the values they were made from
  const queue: unknown[] = [];
  let running = 0;
  let stopped = false;
  let wakeReader: (() => void) | undefined;
  let wakeSource: (() => void) | undefined;
  const resumeSource = () => {
    if (stopped || (running < concurrency && queue.length < limit)) wakeSource?.();
  };
  const add = (result: unknown) => {
    queue.push(result);
    wakeReader?.();
  };

  const readSource = async () => {
    try {
      for await (const value of source) {
        if (stopped) return;
        if (signal.aborted) throw abortError();
        let result: unknown;
        try {
          result = fn(value, { signal });
          if (result === SKIPPED) continue;
          result = Promise.resolve(result);
        } catch (error) {
          result = Promise.reject(error);
        }
        running++;
        (result as Promise<unknown>).then(
          () => {
            running--;
            resumeSource();
          },
          () => {
            running--;
            stopped = true;
            resumeSource();
          },
        );
        add(result);
        if (!stopped && (queue.length >= limit || running >= concurrency)) {
          await new Promise<void>((resolve) => (wakeSource = resolve));
        }
      }
      add(END);
    } catch (error) {
      const failed = Promise.reject(error);
      failed.catch(() => {});
      add(failed);
    } finally {
      stopped = true;
    }
  };
  void readSource();

  try {
    while (true) {
      while (queue.length > 0) {
        const value = await queue[0];
        if (value === END) return;
        if (signal.aborted) throw abortError();
        if (value !== SKIPPED) yield value;
        queue.shift();
        resumeSource();
      }
      await new Promise<void>((resolve) => (wakeReader = resolve));
    }
  } finally {
    stopped = true;
    stopWatching?.();
    resumeSource();
  }
}

export function filter(this: Source, fn: Mapper, options?: Options): AsyncGenerator<unknown> {
  requireFunction(fn, "fn");
  return map.call(this, async (value, given) => ((await fn(value, given)) ? value : SKIPPED), options);
}

export function flatMap(this: Source, fn: Mapper, options?: Options): AsyncGenerator<unknown> {
  const lists = map.call(this, fn, options);
  return (async function* () {
    for await (const list of lists) yield* list as Iterable<unknown>;
  })();
}

export async function forEach(this: Source, fn: Mapper, options?: Options): Promise<void> {
  requireFunction(fn, "fn");
  const calls = map.call(
    this,
    async (value, given) => {
      await fn(value, given);
      return SKIPPED;
    },
    options,
  );
  for await (const _ of calls);
}

export async function find(this: Source, fn: Mapper, options?: Options): Promise<unknown> {
  for await (const value of filter.call(this, fn, options)) return value;
  return undefined;
}

export async function some(this: Source, fn: Mapper, options?: Options): Promise<boolean> {
  for await (const _ of filter.call(this, fn, options)) return true;
  return false;
}

export async function every(this: Source, fn: Mapper, options?: Options): Promise<boolean> {
  requireFunction(fn, "fn");
  return !(await some.call(this, async (value, given) => !(await fn(value, given)), options));
}

export async function toArray(this: Source, options?: Options): Promise<unknown[]> {
  requireOptions(options);
  const result: unknown[] = [];
  for await (const value of this) {
    if (options?.signal?.aborted) throw abortError(options.signal.reason);
    result.push(value);
  }
  return result;
}

export async function reduce(
  this: Source,
  reducer: (previous: any, value: any, options: { signal: AbortSignal }) => unknown,
  ...rest: [initial?: unknown, options?: Options]
): Promise<unknown> {
  requireFunction(reducer, "reducer");
  const options = rest[1];
  requireOptions(options);
  // (an initial value that is undefined counts too)
  let started = rest.length > 0;
  let result = rest[0];
  const outerSignal = options?.signal;
  if (outerSignal?.aborted) {
    const error = abortError(outerSignal.reason);
    const stream = this as any;
    stream.once("error", () => {});
    stream.destroy(error);
    throw error;
  }
  const controller = new AbortController();
  const stopWatching = outerSignal ? onAbort(outerSignal, () => controller.abort()) : undefined;
  try {
    for await (const value of this) {
      throwIfAborted(options);
      if (started) result = await reducer(result, value, { signal: controller.signal });
      else {
        result = value;
        started = true;
      }
    }
    if (!started) {
      throw nodeError(TypeError, "ERR_MISSING_ARGS", "Reduce of an empty stream requires an initial value");
    }
  } finally {
    stopWatching?.();
    controller.abort();
  }
  return result;
}

function requireCount(number: unknown): number {
  const count = Number(number);
  if (Number.isNaN(count)) return 0;
  if (count < 0) {
    throw nodeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "number" is out of range. It must be >= 0. Received ${count}`);
  }
  return count;
}

export function drop(this: Source, number: number, options?: Options): AsyncGenerator<unknown> {
  requireOptions(options);
  let left = requireCount(number);
  const source = this;
  return (async function* () {
    throwIfAborted(options);
    for await (const value of source) {
      throwIfAborted(options);
      if (left-- <= 0) yield value;
    }
  })();
}

export function take(this: Source, number: number, options?: Options): AsyncGenerator<unknown> {
  requireOptions(options);
  let left = requireCount(number);
  const source = this;
  return (async function* () {
    throwIfAborted(options);
    for await (const value of source) {
      throwIfAborted(options);
      if (left-- > 0) yield value;
      // (without asking the source for one more)
      if (left <= 0) return;
    }
  })();
}
