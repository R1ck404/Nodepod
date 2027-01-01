// EventEmitter polyfill -- uses a function constructor (not a class) so that
// EventEmitter.call(this) and Object.create(EventEmitter.prototype) work.
// ES6 classes forbid calling without `new`, which breaks tons of npm packages.

import { isExitSentinel } from "../helpers/event-loop.js";
import { isInternalVfsPath } from "../constants/internal-vfs-paths.js";
import { setImmediate, clearImmediate } from "./timers.js";
import { invalidArgType, nodeError, requireFunction } from "../helpers/argument-errors.js";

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
let captureRejectionsByDefault = false;
const kCapture = Symbol("kCapture");

// where setMaxListeners() keeps the number for an EventTarget
export const kMaxEventTargetListeners: unique symbol = Symbol("events.maxEventTargetListeners");
export const kMaxEventTargetListenersWarned: unique symbol = Symbol("events.maxEventTargetListenersWarned");

function checkListenerCount(value: unknown, name: string): void {
  if (typeof value !== "number") throw invalidArgType(name, "of type number", value);
  if (Number.isNaN(value) || value < 0) {
    throw nodeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "${name}" is out of range. It must be >= 0. Received ${value}`);
  }
}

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

// lazily init the listener map (handles Object.create() bypassing constructor)
function _reg(self: any): Map<string, EventHandler[]> {
  if (!self._registry) self._registry = new Map<string, EventHandler[]>();
  return self._registry;
}

function _ensureSlot(self: any, name: string): EventHandler[] {
  const reg = _reg(self);
  let slot = reg.get(name);
  if (!slot) {
    slot = [];
    reg.set(name, slot);
  }
  return slot;
}

export interface EventEmitter {
  _registry: Map<string, EventHandler[]>;
  _ceiling: number;
  addListener(name: string, handler: EventHandler): this;
  on(name: string, handler: EventHandler): this;
  once(name: string, handler: EventHandler): this;
  removeListener(name: string, handler: EventHandler): this;
  off(name: string, handler: EventHandler): this;
  removeAllListeners(name?: string): this;
  emit(name: string, ...payload: unknown[]): boolean;
  listeners(name: string): EventHandler[];
  rawListeners(name: string): EventHandler[];
  listenerCount(name: string): number;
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

export const EventEmitter = function EventEmitter(this: any, options?: EventEmitterOptions) {
  // guard against double-init (e.g. super() + EventEmitter.call(this))
  if (this && !this._registry) {
    this._registry = new Map<string, EventHandler[]>();
  }
  if (this && this._ceiling === undefined) {
    this._ceiling = DEFAULT_CEILING;
  }
  const capture = options?.captureRejections;
  if (capture !== undefined && typeof capture !== "boolean") {
    throw invalidArgType("options.captureRejections", "of type boolean", capture);
  }
  if (this && (capture ?? captureRejectionsByDefault)) {
    Object.defineProperty(this, kCapture, { value: true, configurable: true });
  }
} as unknown as EventEmitterConstructor;

// What an async listener rejects with goes to the emitter's own handler, or
// to 'error'. In a tick of its own, so that an error thrown there is uncaught.
function captureRejection(emitter: any, result: unknown, name: string, payload: unknown[]): void {
  const then = (result as PromiseLike<unknown> | undefined)?.then;
  if (typeof then !== "function") return;
  then.call(result, undefined, (error: unknown) => {
    globalThis.process.nextTick(() => {
      if (typeof emitter[captureRejectionSymbol] === "function") {
        emitter[captureRejectionSymbol](error, name, ...payload);
        return;
      }
      // (an async 'error' listener that rejects must not call itself again)
      const capturing = Object.getOwnPropertyDescriptor(emitter, kCapture)!;
      Object.defineProperty(emitter, kCapture, { value: false, configurable: true });
      try {
        emitter.emit("error", error);
      } finally {
        Object.defineProperty(emitter, kCapture, capturing);
      }
    });
  });
}

// node emits 'newListener' before a listener is added and 'removeListener'
// after one is removed, with the original function for once() wrappers.
// libraries use them to react to subscriptions (IPC channels ref only while
// someone listens for 'message', signal-exit, ...).
function _announceAdd(target: any, name: string, handler: EventHandler): void {
  if (_reg(target).has("newListener")) {
    target.emit("newListener", name, (handler as any).listener ?? handler);
  }
}

function _announceRemove(target: any, name: string, handler: EventHandler): void {
  if (_reg(target).has("removeListener")) {
    target.emit("removeListener", name, (handler as any).listener ?? handler);
  }
}

EventEmitter.prototype.addListener = function addListener(name: string, handler: EventHandler): any {
  _announceAdd(this, name, handler);
  const slot = _ensureSlot(this, name);
  slot.push(handler);

  // VFS->chokidar HMR bridge: detect FSWatcher by _watched Map
  if (name === 'change' && !_vfsBridged.has(this) && (this as any)._watched instanceof Map) {
    _vfsBridged.add(this);
    _bridgeVfsToWatcher(this as any);
  }

  return this;
};

// on and addListener must be the SAME function reference -- if one calls the other,
// subclass overrides cause infinite recursion
EventEmitter.prototype.on = EventEmitter.prototype.addListener;

EventEmitter.prototype.once = function once(name: string, handler: EventHandler): any {
  const self = this;
  const wrapper: EventHandler = function (this: any, ...payload: unknown[]) {
    self.removeListener(name, wrapper);
    handler.apply(self, payload);
  };
  // Node exposes the original on wrapper.listener so removeListener(original) works
  (wrapper as any).listener = handler;
  // use _ensureSlot directly, not addListener, to avoid recursion
  _announceAdd(this, name, wrapper);
  const slot = _ensureSlot(this, name);
  slot.push(wrapper);
  return this;
};

EventEmitter.prototype.removeListener = function removeListener(name: string, handler: EventHandler): any {
  const slot = _reg(this).get(name);
  if (slot) {
    let pos = slot.indexOf(handler);
    if (pos === -1) {
      // once-wrappers: match by .listener === original handler (Node parity)
      pos = slot.findIndex(
        (fn) => (fn as any).listener === handler,
      );
    }
    if (pos !== -1) {
      const [removed] = slot.splice(pos, 1);
      _announceRemove(this, name, removed);
    }
  }
  return this;
};

EventEmitter.prototype.off = EventEmitter.prototype.removeListener;

EventEmitter.prototype.removeAllListeners = function removeAllListeners(name?: string): any {
  const reg = _reg(this);
  if (!reg.has("removeListener")) {
    if (name !== undefined) reg.delete(name);
    else reg.clear();
    return this;
  }
  // announce each removal, newest first, like node; 'removeListener'
  // listeners go last so they hear about everything else
  const names = name !== undefined
    ? [name]
    : [...reg.keys()].filter((n) => n !== "removeListener").concat("removeListener");
  for (const n of names) {
    const slot = reg.get(n);
    if (!slot) continue;
    for (let i = slot.length - 1; i >= 0; i--) this.removeListener(n, slot[i]);
    reg.delete(n);
  }
  return this;
};

EventEmitter.prototype.emit = function emit(name: string, ...payload: unknown[]): boolean {
  const slot = _reg(this).get(name);
  if (name === "error" && _reg(this).has(errorMonitor as never)) this.emit(errorMonitor as never, ...payload);
  if (!slot || slot.length === 0) {
    if (name === "error") {
      const problem = payload[0];
      if (problem instanceof Error) throw problem;
      throw new Error("Unhandled error event");
    }
    return false;
  }

  // node's EventEmitter.emit is fire-and-forget. returned Promises from
  // async listeners are NOT awaited and do NOT keep the event loop alive.
  // an earlier version of this polyfill registered a Handle per async
  // listener Promise, which broke parity (any listener returning a
  // never-settling Promise leaked a refed Handle, which e.g. made vite's
  // `q` shortcut fail to exit). fire-and-forget is correct.
  //
  // process.exit() throws our branded ProcessExitSentinel and we let it
  // propagate so the wait loop sees didExit and short-circuits the rest
  // of the handlers. other errors swallowed (matches node's per-listener
  // exception handling in events.js for non-error events).

  // fast path: single listener, avoid slice()
  if (slot.length === 1) {
    try {
      const result = slot[0].apply(this, payload) as unknown;
      if (result !== undefined && (this as any)[kCapture]) captureRejection(this, result, name, payload);
    } catch (e) {
      if (isExitSentinel(e)) throw e;
      /* ignore */
    }
    return true;
  }

  const snapshot = slot.slice();
  for (const handler of snapshot) {
    try {
      const result = handler.apply(this, payload) as unknown;
      if (result !== undefined && (this as any)[kCapture]) captureRejection(this, result, name, payload);
    } catch (e) {
      if (isExitSentinel(e)) throw e;
      /* ignore */
    }
  }
  return true;
};

EventEmitter.prototype.listeners = function listeners(name: string): EventHandler[] {
  const slot = _reg(this).get(name);
  return slot ? slot.slice() : [];
};

EventEmitter.prototype.rawListeners = function rawListeners(name: string): EventHandler[] {
  return this.listeners(name);
};

EventEmitter.prototype.listenerCount = function listenerCount(name: string): number {
  const slot = _reg(this).get(name);
  return slot ? slot.length : 0;
};

EventEmitter.prototype.eventNames = function eventNames(): string[] {
  return Array.from(_reg(this).keys());
};

EventEmitter.prototype.setMaxListeners = function setMaxListeners(limit: number): any {
  checkListenerCount(limit, "setMaxListeners");
  this._ceiling = limit;
  return this;
};

EventEmitter.prototype.getMaxListeners = function getMaxListeners(): number {
  return this._ceiling ?? DEFAULT_CEILING;
};

EventEmitter.prototype.prependListener = function prependListener(name: string, handler: EventHandler): any {
  _announceAdd(this, name, handler);
  const slot = _ensureSlot(this, name);
  slot.unshift(handler);
  return this;
};

EventEmitter.prototype.prependOnceListener = function prependOnceListener(name: string, handler: EventHandler): any {
  const self = this;
  const wrapper: EventHandler = function (this: any, ...payload: unknown[]) {
    self.removeListener(name, wrapper);
    handler.apply(self, payload);
  };
  (wrapper as any).listener = handler;
  return this.prependListener(name, wrapper);
};

EventEmitter.listenerCount = function (target: EventEmitter, name: string): number {
  return target.listenerCount(name);
};

// read/write through DEFAULT_CEILING so emitters created after a write
// pick up the updated value
Object.defineProperty(EventEmitter, "defaultMaxListeners", {
  get() {
    return DEFAULT_CEILING;
  },
  set(v: number) {
    const n = Number(v);
    // node accepts 0 (unlimited) and any positive integer, rejects negative
    // or non-numeric.
    if (!Number.isFinite(n) || n < 0) {
      throw new RangeError(
        `defaultMaxListeners must be a non-negative number; got ${v}`,
      );
    }
    DEFAULT_CEILING = n;
  },
  enumerable: true,
  configurable: true,
});

// supports both `import EventEmitter from 'events'` and `import { EventEmitter }`
const moduleFacade = EventEmitter as EventEmitterConstructor & {
  EventEmitter: EventEmitterConstructor;
  once: (target: EventEmitter, name: string) => Promise<unknown[]>;
  on: (target: EventEmitter, name: string) => AsyncIterable<unknown[]>;
  getEventListeners: (target: EventEmitter, name: string) => EventHandler[];
  listenerCount: (target: EventEmitter, name: string) => number;
  EventEmitterAsyncResource: typeof EventEmitterAsyncResource;
};

moduleFacade.EventEmitter = EventEmitter;

moduleFacade.once = async (
  target: EventEmitter,
  name: string,
): Promise<unknown[]> => {
  return new Promise((fulfill, reject) => {
    const onSuccess: EventHandler = (...args: unknown[]) => {
      target.removeListener("error", onFailure);
      fulfill(args);
    };
    const onFailure: EventHandler = (...args: unknown[]) => {
      target.removeListener(name, onSuccess);
      reject(args[0] as Error);
    };
    target.once(name, onSuccess);
    target.once("error", onFailure);
  });
};

moduleFacade.on = (target: EventEmitter, name: string) => {
  // node's events.on(emitter, name) returns an async iterator that:
  //  - buffers events as they arrive so nothing is dropped between awaits
  //  - supports return()/throw() so `for await ... break/throw` cleans up
  //    the internal listener instead of leaking it
  //  - rejects on 'error' emitted from the source emitter
  const unread: unknown[][] = [];
  const waiting: Array<(r: { value: unknown[]; done: boolean }) => void> = [];
  const rejecters: Array<(e: unknown) => void> = [];
  let finished = false;
  let errored: unknown = null;

  const onEvent = (...args: unknown[]) => {
    if (finished) return;
    const w = waiting.shift();
    rejecters.shift();
    if (w) w({ value: args, done: false });
    else unread.push(args);
  };
  const onError = (err: unknown) => {
    if (finished) return;
    errored = err;
    cleanup();
    const r = rejecters.shift();
    waiting.shift();
    if (r) r(err);
  };
  const cleanup = () => {
    if (finished) return;
    finished = true;
    target.removeListener(name, onEvent);
    target.removeListener("error", onError);
  };

  target.on(name, onEvent);
  target.on("error", onError);

  const iter: AsyncIterator<unknown[]> & AsyncIterable<unknown[]> = {
    async next() {
      if (errored) {
        const e = errored;
        errored = null;
        throw e;
      }
      if (unread.length > 0) {
        return { value: unread.shift() as unknown[], done: false };
      }
      if (finished) {
        return { value: undefined as unknown as unknown[], done: true };
      }
      return new Promise<{ value: unknown[]; done: boolean }>(
        (fulfill, reject) => {
          waiting.push(fulfill);
          rejecters.push(reject);
        },
      );
    },
    async return(value?: unknown) {
      cleanup();
      // wake pending awaiters so the for-await exits cleanly
      while (waiting.length > 0) {
        const w = waiting.shift();
        rejecters.shift();
        w?.({ value: undefined as unknown as unknown[], done: true });
      }
      return { value, done: true } as IteratorResult<unknown[]>;
    },
    async throw(err?: unknown) {
      cleanup();
      while (rejecters.length > 0) {
        const r = rejecters.shift();
        waiting.shift();
        r?.(err);
      }
      throw err;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
  return iter;
};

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
  checkListenerCount(limit, "setMaxListeners");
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
export function addAbortListener(signal: AbortSignal, listener: (event?: Event) => void): { [Symbol.dispose](): void } {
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
    [Symbol.dispose]() {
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
  kMaxEventTargetListeners,
  kMaxEventTargetListenersWarned,
  usingDomains: false,
});

Object.defineProperty(EventEmitter, "captureRejections", {
  get: () => captureRejectionsByDefault,
  set(value: unknown) {
    if (typeof value !== "boolean") throw invalidArgType("EventEmitter.captureRejections", "of type boolean", value);
    captureRejectionsByDefault = value;
  },
  enumerable: true,
  configurable: true,
});

moduleFacade.getEventListeners = (target: EventEmitter, name: string) =>
  target.listeners(name);

moduleFacade.listenerCount = (target: EventEmitter, name: string) =>
  target.listenerCount(name);

export default moduleFacade;
