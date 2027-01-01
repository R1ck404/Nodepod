// node:perf_hooks. Marks, measures and the clock are the browser's own, and
// so is the `performance` object, as in Node, where programs get the same one
// from the module and as a global. What Node has on top of a browser is added
// to it. Ported from Node's lib/internal/perf.

import { invalidArgType, invalidArgValue, nodeError, requireFunction, requireObject } from "../helpers/argument-errors.js";
import { nameClasses } from "../helpers/class-names.js";
import { createHistogram, isHistogram, monitorEventLoopDelay, type RecordableHistogram } from "../helpers/histogram.js";
import { inspect } from "./inspect.js";
import { setImmediate } from "./timers.js";

export { createHistogram, monitorEventLoopDelay };

export type MarkResourceTimingFn = (
  timingInfo?: unknown,
  requestedUrl?: unknown,
  initiatorType?: unknown,
  global?: unknown,
  cacheMode?: unknown,
  bodyInfo?: unknown,
  responseStatus?: unknown,
  deliveryType?: unknown,
) => void;

export interface EventLoopUtilization {
  idle: number;
  active: number;
  utilization: number;
}

interface NodePerformance extends Performance {
  markResourceTiming: MarkResourceTimingFn;
  eventLoopUtilization(before?: EventLoopUtilization, earlier?: EventLoopUtilization): EventLoopUtilization;
  timerify<F extends AnyFunction>(fn: F, options?: { histogram?: RecordableHistogram }): F;
  readonly nodeTiming: PerformanceNodeTiming;
}
type AnyFunction = (this: any, ...args: any[]) => any;
type InspectOptions = { depth?: number | null };

const customInspect = Symbol.for("nodejs.util.inspect.custom");
const inspectInside = (value: unknown, options: InspectOptions): string =>
  inspect(value, { ...options, depth: options.depth == null ? null : options.depth - 1 });

const host = globalThis as unknown as Record<string, any>;

export const Performance: typeof globalThis.Performance = host.Performance;
export const PerformanceEntry: typeof globalThis.PerformanceEntry = host.PerformanceEntry;
export const PerformanceMark: typeof globalThis.PerformanceMark = host.PerformanceMark;
export const PerformanceMeasure: typeof globalThis.PerformanceMeasure = host.PerformanceMeasure;
export const PerformanceResourceTiming: typeof globalThis.PerformanceResourceTiming = host.PerformanceResourceTiming;

export const performance = host.performance as NodePerformance;

export const constants = {
  NODE_PERFORMANCE_GC_MAJOR: 4,
  NODE_PERFORMANCE_GC_MINOR: 1,
  NODE_PERFORMANCE_GC_INCREMENTAL: 8,
  NODE_PERFORMANCE_GC_WEAKCB: 16,
  NODE_PERFORMANCE_GC_FLAGS_NO: 0,
  NODE_PERFORMANCE_GC_FLAGS_CONSTRUCT_RETAINED: 2,
  NODE_PERFORMANCE_GC_FLAGS_FORCED: 4,
  NODE_PERFORMANCE_GC_FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING: 8,
  NODE_PERFORMANCE_GC_FLAGS_ALL_AVAILABLE_GARBAGE: 16,
  NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY: 32,
  NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE: 64,
};

/* ------------------------------------------------------------------ */
/*  Observers                                                          */
/* ------------------------------------------------------------------ */

// (Node also has entries of its garbage collector, requests and lookups)
const ENTRY_TYPES = ["function", "mark", "measure", "resource"];

const observers = new Set<PerformanceObserver>();
const pending = new Set<PerformanceObserver>();

// The program goes on until its observers have been told, as in Node.
function deliverSoon(observer: PerformanceObserver): void {
  pending.add(observer);
  if (pending.size > 1) return;
  setImmediate(() => {
    const waiting = [...pending];
    pending.clear();
    for (const each of waiting) each._deliver();
  });
}

function enqueue(entry: PerformanceEntry): void {
  for (const observer of observers) observer._add(entry);
}

// What the page or worker loads is only known to the browser's own observer.
let resourceObserver: globalThis.PerformanceObserver | null = null;

function followResources(): void {
  const isWanted = [...observers].some((observer) => observer._observes("resource"));
  if (isWanted && !resourceObserver && host.PerformanceObserver) {
    resourceObserver = new globalThis.PerformanceObserver((list) => list.getEntries().forEach(enqueue));
    resourceObserver.observe({ type: "resource" });
  } else if (!isWanted && resourceObserver) {
    resourceObserver.disconnect();
    resourceObserver = null;
  }
}

const made = Symbol("made here");

export class PerformanceObserverEntryList {
  #entries: PerformanceEntry[];

  constructor(key?: unknown, entries: PerformanceEntry[] = []) {
    if (key !== made) throw nodeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor");
    this.#entries = entries.sort((a, b) => a.startTime - b.startTime);
  }

  getEntries(): PerformanceEntry[] {
    return [...this.#entries];
  }

  getEntriesByType(type: string): PerformanceEntry[] {
    if (arguments.length === 0) throw missingArgs('"type" argument');
    return this.#entries.filter((entry) => entry.entryType === `${type}`);
  }

  getEntriesByName(name: string, type?: string): PerformanceEntry[] {
    if (arguments.length === 0) throw missingArgs('"name" argument');
    return this.#entries.filter((entry) => entry.name === `${name}` && (type == null || entry.entryType === type));
  }

  [customInspect](depth: number, options: InspectOptions): unknown {
    return depth < 0 ? this : `PerformanceObserverEntryList ${inspectInside(this.#entries, options)}`;
  }
}

const missingArgs = (what: string): Error => nodeError(TypeError, "ERR_MISSING_ARGS", `The ${what} must be specified`);

interface ObserveOptions {
  entryTypes?: string[];
  type?: string;
  buffered?: boolean;
}

export class PerformanceObserver {
  #entries: PerformanceEntry[] = [];
  #types = new Set<string>();
  #isSingle: boolean | undefined;
  #callback: (list: PerformanceObserverEntryList, observer: PerformanceObserver) => void;

  constructor(callback: (list: PerformanceObserverEntryList, observer: PerformanceObserver) => void) {
    requireFunction(callback, "callback");
    this.#callback = callback;
  }

  static get supportedEntryTypes(): string[] {
    return [...ENTRY_TYPES];
  }

  observe(options: ObserveOptions = {}): void {
    requireObject(options, "options");
    const { entryTypes, type, buffered } = options;
    if (entryTypes === undefined && type === undefined) {
      throw missingArgs('"options.entryTypes" or "options.type" argument');
    }
    if (entryTypes != null && type != null) {
      throw invalidArgValue("options.entryTypes", entryTypes, "options.entryTypes can not set with options.type together");
    }
    const isSingle = type !== undefined;
    if (this.#isSingle !== undefined && this.#isSingle !== isSingle) {
      const kind = isSingle ? "single observation" : "multiple observations";
      throw new DOMException(`PerformanceObserver can not change to ${kind}`, "InvalidModificationError");
    }
    this.#isSingle = isSingle;
    if (isSingle) {
      if (!ENTRY_TYPES.includes(type)) return;
      this.#types.add(type);
      if (buffered) for (const entry of performance.getEntriesByType(type)) this._add(entry);
    } else {
      if (!Array.isArray(entryTypes)) throw invalidArgType("options.entryTypes", "an instance of string[]", entryTypes);
      this.#types = new Set(entryTypes.filter((name) => ENTRY_TYPES.includes(name)));
    }
    if (this.#types.size === 0) return this.disconnect();
    observers.add(this);
    followResources();
  }

  disconnect(): void {
    observers.delete(this);
    pending.delete(this);
    this.#entries = [];
    this.#types.clear();
    this.#isSingle = undefined;
    followResources();
  }

  takeRecords(): PerformanceEntry[] {
    const entries = this.#entries;
    this.#entries = [];
    return entries;
  }

  _observes(type: string): boolean {
    return this.#types.has(type);
  }

  _add(entry: PerformanceEntry): void {
    if (!this.#types.has(entry.entryType)) return;
    this.#entries.push(entry);
    deliverSoon(this);
  }

  _deliver(): void {
    this.#callback(new PerformanceObserverEntryList(made, this.takeRecords()), this);
  }

  [customInspect](depth: number, options: InspectOptions): unknown {
    if (depth < 0) return this;
    const state = {
      connected: observers.has(this),
      pending: pending.has(this),
      entryTypes: [...this.#types],
      buffer: this.#entries,
    };
    return `PerformanceObserver ${inspectInside(state, options)}`;
  }
}

nameClasses({ PerformanceObserver, PerformanceObserverEntryList });
for (const [Type, tag] of [
  [PerformanceObserver, "PerformanceObserver"],
  [PerformanceObserverEntryList, "PerformanceObserverEntryList"],
] as const) {
  Object.defineProperty(Type.prototype, Symbol.toStringTag, { value: tag, configurable: true });
}

/* ------------------------------------------------------------------ */
/*  timerify()                                                         */
/* ------------------------------------------------------------------ */

const madeEntry = (name: string, entryType: string, startTime: number, duration: number, detail: unknown): PerformanceEntry => {
  // an entry that the browser can't make, though an instance of its class
  const entry = Object.create(PerformanceEntry?.prototype ?? Object.prototype);
  const values = { name, entryType, startTime, duration, detail };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(entry, key, { value, enumerable: true, configurable: true });
  Object.defineProperty(entry, "toJSON", { value: () => ({ ...values }), configurable: true });
  return entry;
};

function timerify<F extends AnyFunction>(fn: F, options: { histogram?: RecordableHistogram } = {}): F {
  requireFunction(fn, "fn");
  requireObject(options, "options");
  const { histogram } = options;
  if (histogram !== undefined && (!isHistogram(histogram) || typeof histogram.record !== "function")) {
    throw invalidArgType("options.histogram", "an instance of RecordableHistogram", histogram);
  }
  const done = (start: number, args: unknown[]): void => {
    const duration = performance.now() - start;
    // (a browser's clock is coarse: what took no time by it counts as 1 ns)
    histogram?.record(Math.max(1, Math.ceil(duration * 1e6)));
    if (observers.size > 0) enqueue(Object.assign(madeEntry(fn.name, "function", start, duration, args), args));
  };
  function timerified(this: unknown, ...args: unknown[]): unknown {
    const start = performance.now();
    if (new.target) {
      const instance = Reflect.construct(fn, args, fn);
      done(start, args);
      return instance;
    }
    const result: any = Reflect.apply(fn, this, args);
    if (typeof result?.finally === "function") return result.finally(() => done(start, args));
    done(start, args);
    return result;
  }
  return Object.defineProperties(timerified, {
    length: { configurable: false, enumerable: true, value: fn.length },
    name: { configurable: false, enumerable: true, value: `timerified ${fn.name}` },
  }) as unknown as F;
}

/* ------------------------------------------------------------------ */
/*  What Node has on `performance`                                     */
/* ------------------------------------------------------------------ */

// A browser doesn't tell how busy its event loop is. This is what Node answers
// as long as it has measured nothing.
const eventLoopUtilization = (): EventLoopUtilization => ({ idle: 0, active: 0, utilization: 0 });

class PerformanceNodeTiming {
  readonly name = "node";
  readonly entryType = "node";
  readonly startTime = 0;
  declare readonly duration: number;
  readonly nodeStart: number;
  readonly v8Start: number;
  readonly environment: number;
  // (not measured, see eventLoopUtilization)
  readonly loopStart = -1;
  readonly loopExit = -1;
  readonly bootstrapComplete: number;
  readonly idleTime = 0;

  constructor(start: number) {
    this.nodeStart = this.v8Start = this.environment = this.bootstrapComplete = start;
    Object.defineProperty(this, "duration", { get: () => performance.now(), enumerable: true, configurable: true });
  }

  toJSON(): object {
    return { ...this };
  }

  [customInspect](depth: number, options: InspectOptions): unknown {
    return depth < 0 ? this : `PerformanceNodeTiming ${inspectInside(this.toJSON(), options)}`;
  }
}
nameClasses({ PerformanceNodeTiming });

const extended = Symbol.for("nodepod.performance");

/** Gives the browser's `performance` what Node's has too. */
export function installHostPerformanceExtensions(): void {
  const target = performance as any;
  if (!target || target[extended]) return;
  const add = (name: PropertyKey, value: unknown): void => {
    Object.defineProperty(target, name, { value, configurable: true, writable: true });
  };
  add(extended, true);
  for (const name of ["mark", "measure"]) {
    const original = target[name];
    if (typeof original !== "function") continue;
    add(name, {
      [name](...args: unknown[]): unknown {
        const entry = Reflect.apply(original, target, args);
        if (observers.size > 0 && entry) enqueue(entry as PerformanceEntry);
        return entry;
      },
    }[name]);
  }
  add("timerify", timerify);
  add("eventLoopUtilization", eventLoopUtilization);
  const nodeTiming = new PerformanceNodeTiming(target.now());
  add("nodeTiming", nodeTiming);
  const toJSON = target.toJSON?.bind(target);
  add("toJSON", () => ({ ...toJSON?.(), nodeTiming, timeOrigin: target.timeOrigin, eventLoopUtilization: eventLoopUtilization() }));
  // undici calls this after a fetch, of which the browser itself keeps the times
  if (typeof target.markResourceTiming !== "function") add("markResourceTiming", () => {});
  add(customInspect, (depth: number, options: InspectOptions) =>
    depth < 0 ? target : `Performance ${inspectInside({ nodeTiming, timeOrigin: target.timeOrigin }, options)}`);
  // (an entry's properties are getters of its class, which console.log doesn't show)
  if (PerformanceEntry && !(customInspect in PerformanceEntry.prototype)) {
    Object.defineProperty(PerformanceEntry.prototype, customInspect, {
      value(this: PerformanceEntry, depth: number, options: InspectOptions): unknown {
        if (depth < 0) return this;
        return `${this.constructor.name} ${inspectInside(this.toJSON(), options)}`;
      },
      configurable: true,
      writable: true,
    });
  }
}

export default {
  Performance,
  PerformanceEntry,
  PerformanceMark,
  PerformanceMeasure,
  PerformanceObserver,
  PerformanceObserverEntryList,
  PerformanceResourceTiming,
  monitorEventLoopDelay,
  createHistogram,
  performance,
  constants,
};
