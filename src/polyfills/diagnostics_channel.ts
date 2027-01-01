// node:diagnostics_channel: named channels on which libraries tell what they
// do, for whoever wants to trace that. Ported from Node's lib/diagnostics_channel.js.

import { invalidArgType, requireFunction } from "../helpers/argument-errors.js";
import { nameClasses } from "../helpers/class-names.js";

export type ChannelListener = (message: any, name: string | symbol) => void;

/** An AsyncLocalStorage, as far as a channel needs one. */
interface Store {
  run<R>(context: unknown, fn: () => R): R;
}
type Transform = (data: any) => unknown;
type AnyFunction = (this: any, ...args: any[]) => any;

// (the channels are kept as long as the process runs: a program has few, and
// a subscriber must find the channel that was made before it)
const channels = new Map<string | symbol, Channel>();

// An error of a subscriber isn't the publisher's: it's an uncaught one.
function throwLater(error: unknown): void {
  queueMicrotask(() => { throw error; });
}

export class Channel {
  name: string | symbol;
  _subscribers: ChannelListener[] = [];
  _stores = new Map<Store, Transform | undefined>();

  constructor(name: string | symbol) {
    this.name = name;
    channels.set(name, this);
  }

  get hasSubscribers(): boolean {
    return this._subscribers.length > 0 || this._stores.size > 0;
  }

  subscribe(subscription: ChannelListener): void {
    requireFunction(subscription, "subscription");
    // (a copy: publish() may be going through the list)
    this._subscribers = [...this._subscribers, subscription];
  }

  unsubscribe(subscription: ChannelListener): boolean {
    const index = this._subscribers.indexOf(subscription);
    if (index === -1) return false;
    this._subscribers = this._subscribers.filter((_, i) => i !== index);
    return true;
  }

  /** runStores() runs its function with the message, or what `transform` makes of it, in this store. */
  bindStore(store: Store, transform?: Transform): void {
    this._stores.set(store, transform);
  }

  unbindStore(store: Store): boolean {
    return this._stores.delete(store);
  }

  publish(data: unknown): void {
    for (const onMessage of this._subscribers) {
      try {
        onMessage(data, this.name);
      } catch (error) {
        throwLater(error);
      }
    }
  }

  runStores<F extends AnyFunction>(data: unknown, fn: F, thisArg?: unknown, ...args: Parameters<F>): ReturnType<F> {
    let run = (): ReturnType<F> => {
      this.publish(data);
      return Reflect.apply(fn, thisArg, args);
    };
    for (const [store, transform] of this._stores) {
      const next = run;
      run = () => {
        let context: unknown;
        try {
          context = transform ? transform(data) : data;
        } catch (error) {
          throwLater(error);
          return next();
        }
        return store.run(context, next);
      };
    }
    return run();
  }
}

export function channel(name: string | symbol): Channel {
  const known = channels.get(name);
  if (known) return known;
  if (typeof name !== "string" && typeof name !== "symbol") {
    throw invalidArgType("channel", "one of type string or symbol", name);
  }
  return new Channel(name);
}

export function subscribe(name: string | symbol, subscription: ChannelListener): void {
  channel(name).subscribe(subscription);
}

export function unsubscribe(name: string | symbol, subscription: ChannelListener): boolean {
  return channel(name).unsubscribe(subscription);
}

export function hasSubscribers(name: string | symbol): boolean {
  return channels.get(name)?.hasSubscribers ?? false;
}

const TRACE_EVENTS = ["start", "end", "asyncStart", "asyncEnd", "error"] as const;
type TraceEvent = (typeof TRACE_EVENTS)[number];
type TraceChannels = Record<TraceEvent, Channel>;
type TraceListeners = Partial<Record<TraceEvent, ChannelListener>>;
type TraceContext = { result?: unknown; error?: unknown };

function tracingChannelFrom(nameOrChannels: string | TraceChannels, name: TraceEvent): Channel {
  if (typeof nameOrChannels === "string") return channel(`tracing:${nameOrChannels}:${name}`);
  if (typeof nameOrChannels !== "object" || nameOrChannels === null) {
    throw invalidArgType("nameOrChannels", "of type string or an instance of TracingChannel or Object", nameOrChannels);
  }
  const given = nameOrChannels[name];
  if (!(given instanceof Channel)) throw invalidArgType(`nameOrChannels.${name}`, "an instance of Channel", given);
  return given;
}

/** Five channels that together follow calls: before and after each, their callback or promise, and errors. */
export class TracingChannel implements TraceChannels {
  declare readonly start: Channel;
  declare readonly end: Channel;
  declare readonly asyncStart: Channel;
  declare readonly asyncEnd: Channel;
  declare readonly error: Channel;

  constructor(nameOrChannels: string | TraceChannels) {
    for (const name of TRACE_EVENTS) Object.defineProperty(this, name, { value: tracingChannelFrom(nameOrChannels, name) });
  }

  get hasSubscribers(): boolean {
    return TRACE_EVENTS.some((name) => this[name].hasSubscribers);
  }

  subscribe(handlers: TraceListeners): void {
    for (const name of TRACE_EVENTS) if (handlers[name]) this[name].subscribe(handlers[name]);
  }

  unsubscribe(handlers: TraceListeners): boolean {
    let done = true;
    for (const name of TRACE_EVENTS) {
      if (handlers[name] && !this[name].unsubscribe(handlers[name])) done = false;
    }
    return done;
  }

  // Calls `fn` between 'start' and 'end', and tells about what it throws.
  private trace<R>(context: TraceContext, call: () => R): R {
    return this.start.runStores(context, () => {
      try {
        return call();
      } catch (error) {
        context.error = error;
        this.error.publish(context);
        throw error;
      } finally {
        this.end.publish(context);
      }
    });
  }

  traceSync<F extends AnyFunction>(fn: F, context: TraceContext = {}, thisArg?: unknown, ...args: Parameters<F>): ReturnType<F> {
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    return this.trace(context, () => (context.result = Reflect.apply(fn, thisArg, args)) as ReturnType<F>);
  }

  tracePromise<F extends AnyFunction>(fn: F, context: TraceContext = {}, thisArg?: unknown, ...args: Parameters<F>): ReturnType<F> {
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    const settled = () => {
      this.asyncStart.publish(context);
      this.asyncEnd.publish(context);
    };
    return this.trace(context, () => {
      let promise = Reflect.apply(fn, thisArg, args);
      if (!(promise instanceof Promise)) promise = Promise.resolve(promise);
      return promise.then(
        (result: unknown) => {
          context.result = result;
          settled();
          return result;
        },
        (error: unknown) => {
          context.error = error;
          this.error.publish(context);
          settled();
          throw error;
        },
      );
    });
  }

  /** `position` is that of the callback among the arguments. */
  traceCallback<F extends AnyFunction>(
    fn: F,
    position = -1,
    context: TraceContext = {},
    thisArg?: unknown,
    ...args: any[]
  ): ReturnType<F> {
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    const callback = args.at(position);
    requireFunction(callback, "callback");
    const tracing = this;
    args.splice(position, 1, function wrappedCallback(this: unknown, ...results: unknown[]): void {
      const [error, result] = results;
      if (error) {
        context.error = error;
        tracing.error.publish(context);
      } else {
        context.result = result;
      }
      // (with the stores: what was current when the callback is called can be something else)
      tracing.asyncStart.runStores(context, () => {
        try {
          return Reflect.apply(callback, this, results);
        } finally {
          tracing.asyncEnd.publish(context);
        }
      });
    });
    return this.trace(context, () => Reflect.apply(fn, thisArg, args));
  }
}

nameClasses({ Channel, TracingChannel });

export function tracingChannel(nameOrChannels: string | TraceChannels): TracingChannel {
  return new TracingChannel(nameOrChannels);
}

export default {
  channel,
  hasSubscribers,
  subscribe,
  tracingChannel,
  unsubscribe,
  Channel,
};
