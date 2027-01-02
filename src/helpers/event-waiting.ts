// events.once() and events.on(): waiting for the events of an EventEmitter or an
// EventTarget. Ported from Node.js (see THIRD-PARTY-NOTICES.md).

import { invalidArgType, requireInteger, requireObject, requireSignal } from "./argument-errors.js";
import { abortError } from "./stream-checks.js";

type Listener = (...args: any[]) => void;
type Result = IteratorResult<unknown[], undefined>;
interface Waiting {
  resolve(result: Result): void;
  reject(error: unknown): void;
}

export interface OnceOptions {
  signal?: AbortSignal;
}
export interface OnOptions extends OnceOptions {
  /** Events after which there come no more. */
  close?: string[];
  highWaterMark?: number;
  lowWaterMark?: number;
}

function listen(target: any, name: string | symbol, listener: Listener, once = false): void {
  if (typeof target?.on === "function") {
    if (once) target.once(name, listener);
    else target.on(name, listener);
  } else if (typeof target?.addEventListener === "function") {
    target.addEventListener(name, listener, { once });
  } else {
    throw invalidArgType("emitter", "an instance of EventEmitter", target);
  }
}

function unlisten(target: any, name: string | symbol, listener: Listener): void {
  if (typeof target.removeListener === "function") target.removeListener(name, listener);
  // (something that only looks like an emitter may have neither)
  else target.removeEventListener?.(name, listener);
}

export async function once(target: any, name: string | symbol, options: OnceOptions = {}): Promise<unknown[]> {
  requireObject(options, "options");
  const { signal } = options;
  requireSignal(signal, "options.signal");
  if (signal?.aborted) throw abortError(signal.reason);
  return new Promise((resolve, reject) => {
    const stop = () => {
      unlisten(target, name, onEvent);
      unlisten(target, "error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onEvent = (...args: unknown[]) => {
      stop();
      resolve(args);
    };
    const onError = (error: unknown) => {
      stop();
      reject(error);
    };
    const onAbort = () => {
      stop();
      reject(abortError(signal!.reason));
    };
    listen(target, name, onEvent, true);
    // 'error' is an event like any other for an EventTarget
    if (name !== "error" && typeof target.once === "function") target.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function on(target: any, name: string | symbol, options: OnOptions = {}): AsyncIterableIterator<unknown[], undefined> {
  requireObject(options, "options");
  const { signal } = options;
  requireSignal(signal, "options.signal");
  if (signal?.aborted) throw abortError(signal.reason);
  // (the names with a small m are those of older versions)
  const high = options.highWaterMark ?? (options as any).highWatermark ?? Number.MAX_SAFE_INTEGER;
  requireInteger(high, "options.highWaterMark", 1);
  const low = options.lowWaterMark ?? (options as any).lowWatermark ?? 1;
  requireInteger(low, "options.lowWaterMark", 1);

  // the events nobody asked for yet, from `nextUnread` on
  let unread: unknown[][] = [];
  let nextUnread = 0;
  const waiting: Waiting[] = [];
  const listeners: Array<[string | symbol, Listener]> = [];
  let paused = false;
  let failed = false;
  let failure: unknown;
  let finished = false;

  const add = (event: string | symbol, listener: Listener) => {
    listen(target, event, listener);
    listeners.push([event, listener]);
  };
  const close = (): Promise<Result> => {
    signal?.removeEventListener("abort", onAbort);
    for (const [event, listener] of listeners.splice(0)) unlisten(target, event, listener);
    finished = true;
    const done: Result = { value: undefined, done: true };
    for (const { resolve } of waiting.splice(0)) resolve(done);
    return Promise.resolve(done);
  };
  const fail = (error: unknown) => {
    const next = waiting.shift();
    if (next) {
      next.reject(error);
    } else {
      failed = true;
      failure = error;
    }
    void close();
  };
  const onAbort = () => fail(abortError(signal!.reason));
  const onEvent = (...args: unknown[]) => {
    const next = waiting.shift();
    if (next) {
      next.resolve({ value: args, done: false });
      return;
    }
    unread.push(args);
    if (!paused && unread.length - nextUnread > high) {
      paused = true;
      target.pause();
    }
  };

  const iterator: AsyncIterableIterator<unknown[], undefined> = Object.setPrototypeOf(
    {
      next(): Promise<Result> {
        if (nextUnread < unread.length) {
          const value = unread[nextUnread];
          unread[nextUnread++] = undefined as never;
          if (nextUnread === unread.length) {
            unread = [];
            nextUnread = 0;
          }
          if (paused && unread.length - nextUnread < low) {
            target.resume();
            paused = false;
          }
          return Promise.resolve({ value, done: false });
        }
        // once: after an error nothing else is emitted
        if (failed) {
          failed = false;
          return Promise.reject(failure);
        }
        if (finished) return close();
        return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
      },
      return: close,
      throw(error: unknown) {
        if (!(error instanceof Error)) throw invalidArgType("EventEmitter.AsyncIterator", "an instance of Error", error);
        fail(error);
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    },
    AsyncIteratorPrototype,
  );

  add(name, onEvent);
  if (name !== "error" && typeof target.on === "function") add("error", fail);
  for (const event of options.close ?? []) add(event, close);
  signal?.addEventListener("abort", onAbort, { once: true });
  return iterator;
}

// (where a browser keeps the methods all async iterators have)
const AsyncIteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf(async function* () {}.prototype));
