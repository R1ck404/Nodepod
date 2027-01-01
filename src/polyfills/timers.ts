// timer polyfills with Handle tracking. every setTimeout/setInterval/
// setImmediate registers a typed Handle in the active HandleRegistry so the
// event loop knows about it. handles auto-close when a one-shot fires or
// the timer is cleared. script-engine's globalThis patch routes through
// here too, so `node:timers` and bare setTimeout share the same path.

import {
  invalidArgType,
  nodeError,
  outOfRange,
  requireBoolean,
  requireFunction,
  requireNumber,
  requireObject,
  requireSignal,
} from "../helpers/argument-errors.js";
import { nameClasses } from "../helpers/class-names.js";
import { disposeSymbol } from "../helpers/dispose-symbols.js";
import { getRegistry, isExitSentinel, type Handle } from "../helpers/event-loop.js";
import { abortError, onAbort } from "../helpers/stream-checks.js";

// keep references to the raw browser timer functions. captured at import
// so later patches of globalThis.setTimeout don't recurse through us.
const _rawSetTimeout = globalThis.setTimeout.bind(globalThis);
const _rawSetInterval = globalThis.setInterval.bind(globalThis);
const _rawClearTimeout = globalThis.clearTimeout.bind(globalThis);
const _rawClearInterval = globalThis.clearInterval.bind(globalThis);

type Callback = (...args: any[]) => unknown;

// tracked timers so process teardown can cancel the underlying browser ids.
// closeAll() only drops registry handles; without this, intervals keep firing
// in persistent shell workers after Ctrl+C.
const _activeTimers = new Set<Timeout | Immediate>();

// the timers somebody asked the number of: clearTimeout() takes that as well
const _timersById = new Map<number, Timeout>();

/** Cancel every tracked timer. Called from child_process cleanup on exit/abort. */
export function disposeAllTimers(): void {
  for (const timer of Array.from(_activeTimers)) timer._cancel();
}

// node's TIMEOUT_MAX = 2^31 - 1. anything outside [1, TIMEOUT_MAX] (NaN,
// negative, non-finite, non-numeric) is coerced to 1. matches
// lib/internal/timers.js#getTimerDuration in node source.
const TIMEOUT_MAX = 2147483647;

function normalizeDelay(ms: unknown): number {
  const n = Number(ms);
  return n >= 1 && n <= TIMEOUT_MAX ? Math.trunc(n) : 1;
}

export class Timeout {
  _idleTimeout: number;
  _onTimeout: Callback | null;
  _timerArgs: unknown[];
  _repeat: number | null;
  _destroyed = false;
  _handle: Handle;
  private _raw: ReturnType<typeof _rawSetTimeout>;
  private _number = 0;
  // the ref state the user asked for, kept across a refresh() re-arm (a
  // closed handle always reads as unrefed)
  private _wantRef: boolean;

  constructor(callback: Callback, ms: unknown, args: unknown[], isInterval: boolean, isRef = true) {
    this._idleTimeout = normalizeDelay(ms);
    this._onTimeout = callback;
    this._timerArgs = args;
    this._repeat = isInterval ? this._idleTimeout : null;
    this._wantRef = isRef;
    this._handle = getRegistry().register(isInterval ? "Interval" : "Timeout", { refed: isRef });
    this._raw = this._start();
  }

  private _start(): ReturnType<typeof _rawSetTimeout> {
    _activeTimers.add(this);
    // (the browser hands the extra argument to the callback)
    return this._repeat ? _rawSetInterval(fireTimeout, this._idleTimeout, this) : _rawSetTimeout(fireTimeout, this._idleTimeout, this);
  }

  private _stop(): void {
    if (this._repeat) _rawClearInterval(this._raw);
    else _rawClearTimeout(this._raw);
  }

  /** It won't fire any more, unless refresh() starts it again. */
  _finish(): void {
    this._destroyed = true;
    this._handle.close();
    _activeTimers.delete(this);
    if (this._number) _timersById.delete(this._number);
  }

  /** It stays dead, even on refresh(). */
  _cancel(): void {
    this._stop();
    this._onTimeout = null;
    this._finish();
  }

  ref(): this {
    this._wantRef = true;
    this._handle?.ref();
    return this;
  }

  unref(): this {
    this._wantRef = false;
    this._handle?.unref();
    return this;
  }

  hasRef(): boolean {
    return this._handle.refed;
  }

  // Timeout.refresh() re-arms the timer with its original delay, cancelling
  // any pending fire. undici, ws heartbeats, node-fetch, socket.io and many
  // others rely on this; a no-op here breaks those libraries silently.
  refresh(): this {
    if (!this._onTimeout) return this;
    this._stop();
    // refresh resurrects a one-shot Timeout that already fired (common:
    // a heartbeat calling this.refresh() from its own callback). Firing
    // closed its handle, so register a fresh one for the loop to count.
    if (this._handle.closed) {
      this._destroyed = false;
      this._handle = getRegistry().register(this._handle.type, { refed: this._wantRef });
      if (this._number) _timersById.set(this._number, this);
    }
    this._raw = this._start();
    return this;
  }

  close(): this {
    clearTimeout(this);
    return this;
  }

  [Symbol.toPrimitive](): number {
    if (!this._number) {
      // (the browser's own numbers, so none of its timers has the same)
      this._number = Number(this._raw);
      if (!this._destroyed) _timersById.set(this._number, this);
    }
    return this._number;
  }
}

function fireTimeout(timer: Timeout): void {
  const callback = timer._onTimeout;
  if (!callback) return;
  if (!timer._repeat) timer._finish();
  call(timer, callback, timer._timerArgs);
}

// A promise that the callback returns isn't looked at, as in node: when it's
// rejected and nobody handles that, it's an unhandled rejection. But an async
// callback that called process.exit() is no error. In a browser the process
// ignores that rejection; outside one (the Node host) it has to happen here.
const ignoresExitItself = typeof globalThis.addEventListener === "function";

function call(timer: Timeout | Immediate, callback: Callback, args: unknown[]): void {
  try {
    // (functions can have an `apply` of their own)
    const result = Reflect.apply(callback, timer, args);
    if (!ignoresExitItself && result instanceof Promise) {
      result.then(undefined, (e: unknown) => {
        if (!isExitSentinel(e)) throw e;
      });
    }
  } catch (e) {
    if (!isExitSentinel(e)) throw e;
  }
}

// setImmediate approximation of node's check phase. node runs setImmediate
// callbacks after I/O + microtasks and before the next timer tick, in
// scheduling order. we approximate this by queueing into an array and
// draining via a single MessageChannel message per flush cycle (the
// closest browser analogue to the check phase). callbacks enqueued during
// a flush run in the next cycle, not the current one, which preserves the
// scheduling order without collapsing into setTimeout(0).

export class Immediate {
  _onImmediate: Callback | null;
  _argv: unknown[];
  _destroyed = false;
  _handle: Handle;

  constructor(callback: Callback, args: unknown[], isRef = true) {
    this._onImmediate = callback;
    this._argv = args;
    this._handle = getRegistry().register("Immediate", { refed: isRef });
    _activeTimers.add(this);
    _immediateQueue.push(this);
    if (!_immediateScheduled) {
      _immediateScheduled = true;
      _scheduleCheck();
    }
  }

  _cancel(): void {
    this._destroyed = true;
    this._onImmediate = null;
    this._handle.close();
    _activeTimers.delete(this);
  }

  ref(): this {
    this._handle.ref();
    return this;
  }

  unref(): this {
    this._handle.unref();
    return this;
  }

  hasRef(): boolean {
    return this._handle.refed;
  }
}

for (const Type of [Timeout, Immediate]) {
  Object.defineProperty(Type.prototype, disposeSymbol, {
    value: function (this: Timeout | Immediate) { this._cancel(); },
    configurable: true,
    writable: true,
  });
}
nameClasses({ Timeout, Immediate });

const _immediateQueue: Immediate[] = [];
let _immediateScheduled = false;

// MessageChannel is the "check" trampoline. falls back to queueMicrotask
// in environments without it (sandboxed workers without structured-clone).
// both run after the current microtask queue drains, which is what matters
// for nextTick/Promise ordering.
let _scheduleCheck: () => void;
if (typeof MessageChannel !== "undefined") {
  const _mc = new MessageChannel();
  const port = _mc.port1 as MessagePort & { ref?(): void; unref?(): void };
  // Capture native Node methods before browser ports receive guest shims.
  // The trampoline must not keep a headless host alive while its queue is idle.
  const ref = port.ref?.bind(port);
  const unref = port.unref?.bind(port);
  port.onmessage = () => {
    _flushImmediates();
    if (!_immediateScheduled) unref?.();
  };
  unref?.();
  _scheduleCheck = () => {
    ref?.();
    _mc.port2.postMessage(0);
  };
} else {
  _scheduleCheck = () => queueMicrotask(_flushImmediates);
}

function _flushImmediates(): void {
  _immediateScheduled = false;
  // snapshot: entries added during flush run in the next cycle
  const batch = _immediateQueue.splice(0);
  for (const immediate of batch) {
    const callback = immediate._onImmediate;
    if (!callback) continue;
    immediate._cancel();
    try {
      call(immediate, callback, immediate._argv);
    } catch (e) {
      // surface throws as uncaught errors like node does, and go on
      queueMicrotask(() => { throw e as Error; });
    }
  }
  if (_immediateQueue.length > 0 && !_immediateScheduled) {
    _immediateScheduled = true;
    _scheduleCheck();
  }
}

export function setTimeout(callback: Callback, ms?: number, ...args: unknown[]): Timeout {
  requireFunction(callback, "callback");
  return new Timeout(callback, ms, args, false);
}

export function setInterval(callback: Callback, ms?: number, ...args: unknown[]): Timeout {
  requireFunction(callback, "callback");
  return new Timeout(callback, ms, args, true);
}

export function setImmediate(callback: Callback, ...args: unknown[]): Immediate {
  requireFunction(callback, "callback");
  return new Immediate(callback, args);
}

/** Takes the object or its number, of any kind of timer. */
export function clearTimeout(timer: unknown): void {
  if (timer instanceof Timeout || timer instanceof Immediate) timer._cancel();
  else if (typeof timer === "number" || typeof timer === "string") {
    const known = _timersById.get(Number(timer));
    if (known) known._cancel();
    // the number of a timer that the browser itself made
    else _rawClearTimeout(Number(timer));
  }
}

export function clearInterval(timer: unknown): void {
  clearTimeout(timer);
}

export function clearImmediate(immediate: unknown): void {
  if (immediate instanceof Immediate) immediate._cancel();
}

interface PromiseOptions {
  signal?: AbortSignal;
  ref?: boolean;
}

function checkOptions(options: PromiseOptions): void {
  requireObject(options, "options");
  requireSignal(options.signal, "options.signal");
  if (options.ref !== undefined) requireBoolean(options.ref, "options.ref");
}

/** Resolves with `value` when the timer that `start` makes has fired, unless the signal stops it. */
function timerPromise<T>(
  options: PromiseOptions,
  value: T,
  start: (done: (value: T) => void, isRef?: boolean) => Timeout | Immediate,
): Promise<T> {
  const { signal, ref } = options;
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  return new Promise((resolve, reject) => {
    const timer = start((result) => {
      stopWaiting?.();
      resolve(result);
    }, ref);
    const stopWaiting = signal && onAbort(signal, () => {
      timer._cancel();
      reject(abortError(signal.reason));
    });
  });
}

// (an async function: what's wrong with the arguments is a rejection)
async function timeoutPromise<T = void>(ms?: number, value?: T, options: PromiseOptions = {}): Promise<T> {
  if (ms !== undefined) requireNumber(ms, "delay");
  checkOptions(options);
  return timerPromise(options, value as T, (done, isRef) => new Timeout(done, ms, [value], false, isRef));
}

async function immediatePromise<T = void>(value?: T, options: PromiseOptions = {}): Promise<T> {
  checkOptions(options);
  return timerPromise(options, value as T, (done, isRef) => new Immediate(done, [value], isRef));
}

/** Gives the value for every tick, those that passed while nobody asked too. */
async function* intervalIterator<T = void>(ms?: number, value?: T, options: PromiseOptions = {}): AsyncGenerator<T, void> {
  if (ms !== undefined) requireNumber(ms, "delay");
  checkOptions(options);
  const { signal, ref } = options;
  if (signal?.aborted) throw abortError(signal.reason);
  let ticks = 0;
  let wake: (() => void) | undefined;
  const interval = new Timeout(() => {
    ticks++;
    wake?.();
  }, ms, [], true, ref);
  const stopWaiting = signal && onAbort(signal, () => {
    interval._cancel();
    wake?.();
  });
  try {
    while (!signal?.aborted) {
      if (ticks === 0) await new Promise<void>((resolve) => { wake = resolve; });
      for (; ticks > 0; ticks--) yield value as T;
    }
    throw abortError(signal.reason);
  } finally {
    interval._cancel();
    stopWaiting?.();
  }
}

const schedulers = new WeakSet<object>();

class Scheduler {
  constructor() {
    throw nodeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor");
  }
  yield(): Promise<void> {
    requireScheduler(this);
    return immediatePromise();
  }
  wait(delay: number, options?: PromiseOptions): Promise<void> {
    requireScheduler(this);
    return timeoutPromise(delay, undefined, options);
  }
}
nameClasses({ Scheduler });

function requireScheduler(value: object): void {
  if (!schedulers.has(value)) {
    throw nodeError(TypeError, "ERR_INVALID_THIS", 'Value of "this" must be of type Scheduler');
  }
}

const scheduler: Scheduler = Object.create(Scheduler.prototype);
schedulers.add(scheduler);

export const promises = {
  setTimeout: timeoutPromise,
  setImmediate: immediatePromise,
  setInterval: intervalIterator,
  scheduler,
};

// The functions of before Node 10, with which any object could be a timer: it
// keeps its time in `_idleTimeout`, and `_onTimeout` is called when that is up.
interface EnrolledItem {
  _idleTimeout?: number;
  _onTimeout?: () => void;
}
const _enrolled = new WeakMap<EnrolledItem, Timeout>();

export function enroll(item: EnrolledItem, msecs: number): void {
  if (typeof msecs !== "number") throw invalidArgType("msecs", "of type number", msecs);
  if (!(msecs >= 0 && Number.isFinite(msecs))) {
    throw outOfRange("msecs", "a non-negative finite number", msecs);
  }
  clearTimeout(_enrolled.get(item));
  _enrolled.delete(item);
  item._idleTimeout = Math.min(msecs, TIMEOUT_MAX);
}

/** Starts the time of an enrolled object, or starts it again. */
export function active(item: EnrolledItem): void {
  activate(item, true);
}

/** The same, without keeping the process alive for it. */
export function _unrefActive(item: EnrolledItem): void {
  activate(item, false);
}

function activate(item: EnrolledItem, keepsAlive: boolean): void {
  const ms = item._idleTimeout;
  if (ms === undefined || ms < 0) return;
  clearTimeout(_enrolled.get(item));
  const timer = setTimeout(() => {
    _enrolled.delete(item);
    item._onTimeout?.();
  }, ms);
  if (!keepsAlive) timer.unref();
  _enrolled.set(item, timer);
}

export function unenroll(item: EnrolledItem): void {
  clearTimeout(_enrolled.get(item));
  _enrolled.delete(item);
  item._idleTimeout = -1;
}

// util.promisify(setTimeout)(ms, value) resolves with value, like Node
const kPromisifyCustom = Symbol.for("nodejs.util.promisify.custom");
(setTimeout as any)[kPromisifyCustom] = promises.setTimeout;
(setImmediate as any)[kPromisifyCustom] = promises.setImmediate;

export default {
  setTimeout,
  setInterval,
  setImmediate,
  clearTimeout,
  clearInterval,
  clearImmediate,
  enroll,
  unenroll,
  active,
  _unrefActive,
  promises,
};
