// EventEmitter polyfill -- uses a function constructor (not a class) so that
// EventEmitter.call(this) and Object.create(EventEmitter.prototype) work.
// ES6 classes forbid calling without `new`, which breaks tons of npm packages.

import { disposeSymbol } from "../helpers/dispose-symbols.js";
import { isExitSentinel } from "../helpers/event-loop.js";
import { isInternalVfsPath } from "../constants/internal-vfs-paths.js";
import { inspect } from "./inspect.js";
import { setImmediate, clearImmediate } from "./timers.js";
import { invalidArgType, nodeError, requireBoolean, requireFunction, requireNumber } from "../helpers/argument-errors.js";
import { on, once } from "../helpers/event-waiting.js";
import { withName } from "../helpers/class-names.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventHandler = (...args: any[]) => void;

// node exposes EventEmitter.defaultMaxListeners as a mutable static. jest
// sets it to 0 (meaning "unlimited") to silence the warning in its test
// suite, pino does the same. module-level so reads and writes share state.
let DEFAULT_CEILING = 10;

/** Listeners of this event see each 'error' first, without handling it. */
export const errorMonitor: unique symbol = Symbol("events.errorMonitor");
/** The method that gets the rejections of async listeners (captureRejections). */
export const captureRejectionSymbol: unique symbol = Symbol.for("nodejs.rejection") as never;
const kCapture = Symbol("kCapture");

/**
 * By event, what an emitter does when a listener throws or rejects: a server
 * still has to answer. (Programs don't get this: they see the default export.)
 */
export const kOnFailure = Symbol("kOnFailure");

// where setMaxListeners() keeps the number for an EventTarget
export const kMaxEventTargetListeners: unique symbol = Symbol("events.maxEventTargetListeners");
export const kMaxEventTargetListenersWarned: unique symbol = Symbol("events.maxEventTargetListenersWarned");

// VFS->chokidar HMR bridge: chokidar's async fs.watch() setup chain doesn't
// complete in browser, so we detect FSWatchers by _watched Map and bridge
// VFS file changes directly to the watcher.
const _vfsBridged = new WeakSet<object>();
const _vfsBridgeCleanups = new Set<() => void>();

function _bridgeVfsToWatcher(watcher: EventEmitter): void {
  const vol = (globalThis as any).__nodepodVolume;
  if (!vol || typeof vol.onGlobalChange !== 'function') {
    return;
  }

  // coalesce per-path so the several VFS events of one logical write
  // (truncate + write, or a batch synced from another thread in one task)
  // emit once. A write lands within a single task, so waiting for the next
  // task is enough; a fixed delay here was added straight onto HMR latency.
  const pending = new Map<string, string>();
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  const flush = () => {
    scheduled = undefined;
    const batch = Array.from(pending);
    pending.clear();
    for (const [path, event] of batch) {
      if (event === 'change' || event === 'add' || event === 'addDir' || event === 'unlink') {
        watcher.emit(event, path);
      }
    }
  };

  const cleanup = vol.onGlobalChange((path: string, event: string) => {
    if (
      path.includes("/node_modules/") ||
      path.includes("/.cache/") ||
      isInternalVfsPath(path)
    ) {
      return;
    }

    pending.set(path, event);
    // MessageChannel-backed check phase: one task for the whole batch,
    // without the browser's background-tab timer clamp.
    if (!scheduled) scheduled = setImmediate(flush);
  });
  const selfCleanup = () => {
    cleanup();
    if (scheduled) clearImmediate(scheduled);
    scheduled = undefined;
    pending.clear();
    _vfsBridgeCleanups.delete(selfCleanup);
  };
  _vfsBridgeCleanups.add(selfCleanup);
  watcher.once('close', selfCleanup);
}

// What an emitter knows about its listeners is in properties with Node's names:
// there are packages that read them, and copies of this class (`events` on npm,
// eventemitter wrappers) that share them. By event a function, or several in an array.
type Listeners = Record<string | symbol, EventHandler | (EventHandler[] & { warned?: boolean }) | undefined>;

const noListeners = (): Listeners => Object.create(null);

/** Whether an emitter had its own `_events` before the constructor ran; then events stay in it. */
const kShapeMode = Symbol("shapeMode");

export interface EventEmitter {
  _maxListeners: number | undefined;
  addListener(name: string, handler: EventHandler): this;
  on(name: string, handler: EventHandler): this;
  once(name: string, handler: EventHandler): this;
  removeListener(name: string, handler: EventHandler): this;
  off(name: string, handler: EventHandler): this;
  removeAllListeners(name?: string): this;
  emit(name: string, ...payload: unknown[]): boolean;
  listeners(name: string): EventHandler[];
  rawListeners(name: string): EventHandler[];
  listenerCount(name: string, handler?: EventHandler): number;
  eventNames(): string[];
  setMaxListeners(limit: number): this;
  getMaxListeners(): number;
  prependListener(name: string, handler: EventHandler): this;
  prependOnceListener(name: string, handler: EventHandler): this;
}

export interface EventEmitterOptions {
  captureRejections?: boolean;
}

export interface EventEmitterConstructor {
  new(options?: EventEmitterOptions): EventEmitter;
  (options?: EventEmitterOptions): void;
  prototype: EventEmitter;
  EventEmitter: EventEmitterConstructor;
  defaultMaxListeners: number;
  listenerCount(target: EventEmitter, name: string): number;
  once(target: EventEmitter, name: string): Promise<unknown[]>;
  on(target: EventEmitter, name: string): AsyncIterable<unknown[]>;
  getEventListeners(target: EventEmitter, name: string): EventHandler[];
}

export const EventEmitter = withName("EventEmitter", function (this: any, options?: EventEmitterOptions) {
  if (this) init.call(this, options);
} as unknown as EventEmitterConstructor);

function init(this: any, options?: EventEmitterOptions): void {
  // (not those of a prototype that is an emitter itself)
  if (this._events === undefined || this._events === Object.getPrototypeOf(this)?._events) {
    this._events = noListeners();
    this._eventsCount = 0;
    this[kShapeMode] = false;
  } else {
    this[kShapeMode] = true;
  }
  this._maxListeners ||= undefined;
  const capture = options?.captureRejections;
  if (capture) {
    requireBoolean(capture, "options.captureRejections");
    this[kCapture] = capture;
  } else {
    this[kCapture] = (EventEmitter.prototype as any)[kCapture];
  }
}

Object.assign(EventEmitter.prototype, { _events: undefined, _eventsCount: 0, _maxListeners: undefined });
Object.defineProperty(EventEmitter.prototype, kCapture, { value: false, writable: true });

// What an async listener rejects with goes to the emitter's own handler, or
// to 'error'. In a tick of its own, so that an error thrown there is uncaught.
function captureRejection(emitter: any, result: unknown, name: string, payload: unknown[]): void {
  try {
    const then = (result as PromiseLike<unknown>).then;
    if (typeof then !== "function") return;
    then.call(result, undefined, (error: unknown) => {
      globalThis.process.nextTick(() => {
        if (typeof emitter[captureRejectionSymbol] === "function") {
          emitter[captureRejectionSymbol](error, name, ...payload);
          return;
        }
        // (an async 'error' listener that rejects must not call itself again)
        const capturing = emitter[kCapture];
        emitter[kCapture] = false;
        try {
          emitter.emit("error", error);
        } finally {
          emitter[kCapture] = capturing;
        }
      });
    });
  } catch (error) {
    emitter.emit("error", error);
  }
}

function warnOfLeak(emitter: any, name: string | symbol, count: number, limit: number): void {
  const warning = new Error(
    `Possible EventEmitter memory leak detected. ${count} ${String(name)} listeners ` +
      `added to ${inspect(emitter, { depth: -1 })}. MaxListeners is ${limit}. Use emitter.setMaxListeners() to increase limit`,
  );
  warning.name = "MaxListenersExceededWarning";
  globalThis.process?.emitWarning?.(Object.assign(warning, { emitter, type: name, count }));
}

// Node emits 'newListener' before a listener is added and 'removeListener'
// after one is removed, with the original function for once() wrappers.
// Libraries use them to react to subscriptions (IPC channels ref only while
// someone listens for 'message', signal-exit, ...).
function addListenerTo(emitter: any, name: string, handler: EventHandler, first: boolean): void {
  requireFunction(handler, "listener");
  let events: Listeners | undefined = emitter._events;
  if (events === undefined) {
    events = emitter._events = noListeners();
    emitter._eventsCount = 0;
  } else if (events.newListener !== undefined) {
    emitter.emit("newListener", name, (handler as any).listener ?? handler);
    // (a listener of that can have removed them all)
    events = emitter._events as Listeners;
  }
  const existing = events[name];
  if (existing === undefined) {
    events[name] = handler;
    emitter._eventsCount++;
    return;
  }
  let several;
  if (typeof existing === "function") {
    several = events[name] = first ? [handler, existing] : [existing, handler];
  } else {
    several = existing;
    if (first) several.unshift(handler);
    else several.push(handler);
  }
  const limit = emitter._maxListeners ?? EventEmitter.defaultMaxListeners;
  if (limit > 0 && several.length > limit && !(several as { warned?: boolean }).warned) {
    (several as { warned?: boolean }).warned = true;
    warnOfLeak(emitter, name, several.length, limit);
  }
}

EventEmitter.prototype.addListener = function addListener(name: string, handler: EventHandler): any {
  addListenerTo(this, name, handler, false);
  // VFS->chokidar HMR bridge: detect FSWatcher by _watched Map
  if (name === "change" && !_vfsBridged.has(this) && (this as any)._watched instanceof Map) {
    _vfsBridged.add(this);
    _bridgeVfsToWatcher(this as any);
  }
  return this;
};

// on and addListener must be the SAME function reference -- if one calls the other,
// subclass overrides cause infinite recursion
EventEmitter.prototype.on = EventEmitter.prototype.addListener;

EventEmitter.prototype.prependListener = function prependListener(name: string, handler: EventHandler): any {
  addListenerTo(this, name, handler, true);
  return this;
};

/** Has the listener itself as `listener`, by which it is found again. */
function onceWrapper(emitter: EventEmitter, name: string, listener: EventHandler): EventHandler {
  let fired = false;
  const wrapper = (...payload: unknown[]) => {
    if (fired) return;
    emitter.removeListener(name, wrapper);
    fired = true;
    return listener.apply(emitter, payload);
  };
  wrapper.listener = listener;
  return wrapper;
}

// (these two go through on() and prependListener(), which classes override)
EventEmitter.prototype.once = function once(name: string, handler: EventHandler): any {
  requireFunction(handler, "listener");
  this.on(name, onceWrapper(this, name, handler));
  return this;
};

EventEmitter.prototype.prependOnceListener = function prependOnceListener(name: string, handler: EventHandler): any {
  requireFunction(handler, "listener");
  this.prependListener(name, onceWrapper(this, name, handler));
  return this;
};

EventEmitter.prototype.removeListener = function removeListener(this: any, name: string, handler: EventHandler): any {
  requireFunction(handler, "listener");
  const events: Listeners | undefined = this._events;
  const list = events?.[name];
  if (events === undefined || list === undefined) return this;
  if (typeof list === "function") {
    const original = (list as any).listener;
    if (list !== handler && original !== handler) return this;
    this._eventsCount--;
    if (this[kShapeMode]) events[name] = undefined;
    else if (this._eventsCount === 0) this._events = noListeners();
    else {
      delete events[name];
      if (events.removeListener) this.emit("removeListener", name, original ?? handler);
    }
    return this;
  }
  // the one that was added last, by itself or with once()
  let position = list.length - 1;
  while (position >= 0 && list[position] !== handler && (list[position] as any).listener !== handler) position--;
  if (position < 0) return this;
  list.splice(position, 1);
  if (list.length === 1) events[name] = list[0];
  if (events.removeListener !== undefined) this.emit("removeListener", name, handler);
  return this;
};

EventEmitter.prototype.off = EventEmitter.prototype.removeListener;

EventEmitter.prototype.removeAllListeners = function removeAllListeners(this: any, name?: string): any {
  const events: Listeners | undefined = this._events;
  if (events === undefined) return this;
  const all = arguments.length === 0;
  if (events.removeListener === undefined) {
    if (all || (events[name!] !== undefined && --this._eventsCount === 0)) {
      this._events = noListeners();
      this._eventsCount = 0;
    } else {
      delete events[name!];
    }
    this[kShapeMode] = false;
    return this;
  }
  // announce each removal; the 'removeListener' listeners go last, so that
  // they hear about everything else
  if (all) {
    for (const key of Reflect.ownKeys(events)) {
      if (key !== "removeListener") this.removeAllListeners(key);
    }
    this.removeAllListeners("removeListener");
    this._events = noListeners();
    this._eventsCount = 0;
    this[kShapeMode] = false;
    return this;
  }
  const list = events[name!];
  if (typeof list === "function") this.removeListener(name, list);
  else if (list !== undefined) for (let i = list.length - 1; i >= 0; i--) this.removeListener(name, list[i]);
  return this;
};

/** What emit("error") throws when nobody listens for it. */
function unhandled(problem: unknown): unknown {
  if (problem instanceof Error) return problem;
  let shown;
  try {
    shown = inspect(problem);
  } catch {
    shown = problem;
  }
  return Object.assign(nodeError(Error, "ERR_UNHANDLED_ERROR", `Unhandled error. (${shown})`), { context: problem });
}

// Nothing waits for the promises of async listeners, and they don't keep a
// program alive either.
//
// process.exit() throws our branded ProcessExitSentinel and we let it
// propagate so the wait loop sees didExit and short-circuits the rest
// of the handlers. Other errors are swallowed.
function listenerFailed(emitter: any, error: unknown, name: string, payload: unknown[]): void {
  if (isExitSentinel(error)) throw error;
  emitter[kOnFailure]?.[name]?.(error, ...payload);
}

/** What a listener returned, if it was something. */
function listenerReturned(emitter: any, result: unknown, name: string, payload: unknown[]): void {
  if (emitter[kCapture]) captureRejection(emitter, result, name, payload);
  else if (emitter[kOnFailure]?.[name]) {
    Promise.resolve(result).catch((error) => listenerFailed(emitter, error, name, payload));
  }
}

EventEmitter.prototype.emit = function emit(this: any, name: string, ...payload: unknown[]): boolean {
  const events: Listeners | undefined = this._events;
  if (name === "error") {
    if (events?.[errorMonitor] !== undefined) this.emit(errorMonitor, ...payload);
    if (events?.error === undefined) throw unhandled(payload[0]);
  }
  const listeners = events?.[name];
  if (listeners === undefined) return false;
  // (twice the same: this runs for every chunk of every stream)
  if (typeof listeners === "function") {
    try {
      const result = listeners.apply(this, payload) as unknown;
      if (result !== undefined && result !== null) listenerReturned(this, result, name, payload);
    } catch (error) {
      listenerFailed(this, error, name, payload);
    }
    return true;
  }
  const snapshot = listeners.slice();
  for (let i = 0; i < snapshot.length; i++) {
    try {
      const result = snapshot[i].apply(this, payload) as unknown;
      if (result !== undefined && result !== null) listenerReturned(this, result, name, payload);
    } catch (error) {
      listenerFailed(this, error, name, payload);
    }
  }
  return true;
};

/** With the functions that once() wraps around its listeners. */
EventEmitter.prototype.rawListeners = function rawListeners(this: any, name: string): EventHandler[] {
  const list: EventHandler | EventHandler[] | undefined = this._events?.[name];
  if (list === undefined) return [];
  return typeof list === "function" ? [list] : list.slice();
};

EventEmitter.prototype.listeners = function listeners(name: string): EventHandler[] {
  return EventEmitter.prototype.rawListeners.call(this, name).map((handler: any) => handler.listener || handler);
};

EventEmitter.prototype.listenerCount = function listenerCount(name: string, handler?: EventHandler): number {
  const list: EventHandler | EventHandler[] | undefined = (this as any)._events?.[name];
  if (list === undefined) return 0;
  if (handler == null) return typeof list === "function" ? 1 : list.length;
  return EventEmitter.prototype.rawListeners
    .call(this, name)
    .filter((listener: any) => listener === handler || listener.listener === handler).length;
};

EventEmitter.prototype.eventNames = function eventNames(this: any): string[] {
  return this._eventsCount > 0 ? (Reflect.ownKeys(this._events) as string[]) : [];
};

EventEmitter.prototype.setMaxListeners = function setMaxListeners(limit: number): any {
  requireNumber(limit, "setMaxListeners", 0);
  this._maxListeners = limit;
  return this;
};

EventEmitter.prototype.getMaxListeners = function getMaxListeners(): number {
  return this._maxListeners ?? EventEmitter.defaultMaxListeners;
};

// read/write through DEFAULT_CEILING so emitters created after a write
// pick up the updated value (0 is unlimited)
Object.defineProperty(EventEmitter, "defaultMaxListeners", {
  get: () => DEFAULT_CEILING,
  set(limit: number) {
    requireNumber(limit, "defaultMaxListeners", 0);
    DEFAULT_CEILING = limit;
  },
  enumerable: true,
  configurable: true,
});

// (the build shortens their names; on and off are the same as the full ones)
for (const name of Object.keys(EventEmitter.prototype)) {
  const method = (EventEmitter.prototype as any)[name];
  if (typeof method === "function" && name !== "on" && name !== "off") withName(name, method);
}

// supports both `import EventEmitter from 'events'` and `import { EventEmitter }`
const moduleFacade = EventEmitter as EventEmitterConstructor & {
  EventEmitter: EventEmitterConstructor;
  once: typeof once;
  on: typeof on;
  getEventListeners: (target: EventEmitter, name: string) => EventHandler[];
  listenerCount: (target: EventEmitter, name: string) => number;
  EventEmitterAsyncResource: typeof EventEmitterAsyncResource;
};

moduleFacade.EventEmitter = EventEmitter;

moduleFacade.once = once;
moduleFacade.on = on;

/**
 * EventEmitterAsyncResource: an EventEmitter tied to an async resource (Node >= 17.4). Nodepod has no
 * async-context tracking, so the resource runs callbacks directly; emitted events run in place.
 * Used by tinypool (Vitest's worker pool) and other libraries that subclass it.
 */
let nextAsyncId = 1;
export class EventEmitterAsyncResource extends (EventEmitter as unknown as { new (opts?: object): EventEmitter }) {
  readonly asyncResource: {
    readonly eventEmitter: EventEmitterAsyncResource;
    asyncId(): number;
    triggerAsyncId(): number;
    runInAsyncScope<R>(fn: (...args: unknown[]) => R, thisArg?: unknown, ...args: unknown[]): R;
    emitDestroy(): void;
    bind<F extends (...args: unknown[]) => unknown>(fn: F): F;
  };
  constructor(options?: { name?: string; triggerAsyncId?: number; requireManualDestroy?: boolean; captureRejections?: boolean } | string) {
    super(typeof options === "object" ? options : undefined);
    const id = nextAsyncId++;
    const trigger = typeof options === "object" && options.triggerAsyncId ? options.triggerAsyncId : 0;
    const emitter = this;
    this.asyncResource = {
      eventEmitter: emitter,
      asyncId: () => id,
      triggerAsyncId: () => trigger,
      runInAsyncScope: (fn, thisArg, ...args) => fn.apply(thisArg, args),
      emitDestroy: () => {},
      bind: (fn) => fn,
    };
  }
  emit(event: string | symbol, ...args: unknown[]): boolean {
    return this.asyncResource.runInAsyncScope(
      () => (EventEmitter.prototype as unknown as { emit: (e: string | symbol, ...a: unknown[]) => boolean }).emit.call(this, event, ...args),
    );
  }
  emitDestroy(): void {
    this.asyncResource.emitDestroy();
  }
  asyncId(): number {
    return this.asyncResource.asyncId();
  }
  triggerAsyncId(): number {
    return this.asyncResource.triggerAsyncId();
  }
}

moduleFacade.EventEmitterAsyncResource = EventEmitterAsyncResource;

const isEventTarget = (value: unknown): value is EventTarget =>
  typeof value === "object" && value !== null && typeof (value as EventTarget).addEventListener === "function";
const isAbortSignal = (value: unknown): value is AbortSignal =>
  typeof value === "object" && value !== null && "aborted" in value;

/** For the given emitters and event targets, or for all that are still to be made. */
export function setMaxListeners(limit: number = DEFAULT_CEILING, ...eventTargets: unknown[]): void {
  requireNumber(limit, "setMaxListeners", 0);
  if (eventTargets.length === 0) {
    DEFAULT_CEILING = limit;
    return;
  }
  for (const target of eventTargets as any[]) {
    if (isEventTarget(target)) {
      Object.defineProperty(target, kMaxEventTargetListeners, { value: limit, writable: true, configurable: true });
    } else if (typeof target?.setMaxListeners === "function") {
      target.setMaxListeners(limit);
    } else {
      throw invalidArgType("eventTargets", "an instance of EventEmitter or EventTarget", target);
    }
  }
}

export function getMaxListeners(emitter: unknown): number {
  const target = emitter as any;
  if (typeof target?.getMaxListeners === "function") return target.getMaxListeners();
  // (Node sets no limit for abort signals)
  if (isEventTarget(target)) return (target as any)[kMaxEventTargetListeners] ?? (isAbortSignal(target) ? 0 : DEFAULT_CEILING);
  throw invalidArgType("emitter", "an instance of EventEmitter or EventTarget", target);
}

/** Calls `listener` once when `signal` aborts, also if something stops the event's propagation. */
export function addAbortListener(signal: AbortSignal, listener: (event?: Event) => void): { [disposeSymbol](): void } {
  if (!isAbortSignal(signal)) throw invalidArgType("signal", "an instance of AbortSignal", signal);
  requireFunction(listener, "listener");
  let remove: (() => void) | undefined;
  if (signal.aborted) {
    queueMicrotask(() => listener());
  } else {
    signal.addEventListener("abort", listener, { once: true });
    remove = () => signal.removeEventListener("abort", listener);
  }
  return {
    [disposeSymbol]() {
      remove?.();
    },
  };
}

Object.assign(moduleFacade, {
  setMaxListeners,
  getMaxListeners,
  addAbortListener,
  errorMonitor,
  captureRejectionSymbol,
  init,
  kMaxEventTargetListeners,
  kMaxEventTargetListenersWarned,
  usingDomains: false,
});

Object.defineProperty(EventEmitter, "captureRejections", {
  get: () => (EventEmitter.prototype as any)[kCapture],
  set(value: unknown) {
    requireBoolean(value, "EventEmitter.captureRejections");
    (EventEmitter.prototype as any)[kCapture] = value;
  },
  enumerable: true,
  configurable: true,
});

// (a browser doesn't tell which listeners an EventTarget has)
moduleFacade.getEventListeners = (target: EventEmitter, name: string) => {
  if (typeof target?.listeners === "function") return target.listeners(name);
  if (isEventTarget(target)) return [];
  throw invalidArgType("emitter", "an instance of EventEmitter or EventTarget", target);
};

// (also of emitters that don't have the method)
moduleFacade.listenerCount = (target: EventEmitter, name: string) =>
  typeof target.listenerCount === "function"
    ? target.listenerCount(name)
    : EventEmitter.prototype.listenerCount.call(target, name);

export default moduleFacade;
