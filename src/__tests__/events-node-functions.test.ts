import { describe, it, expect } from "vitest";
import EventEmitter, * as events from "../polyfills/events";

const invalidType = expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" });

describe("events.setMaxListeners and events.getMaxListeners", () => {
  it("work on emitters and on event targets", () => {
    const emitter = new EventEmitter();
    const target = new EventTarget();
    const { signal } = new AbortController();
    expect(events.getMaxListeners(emitter)).toBe(10);
    expect(events.getMaxListeners(target)).toBe(10);
    expect(events.getMaxListeners(signal)).toBe(0);
    events.setMaxListeners(5, emitter, target, signal);
    expect([emitter, target, signal].map((one) => events.getMaxListeners(one))).toEqual([5, 5, 5]);
    expect(emitter.getMaxListeners()).toBe(5);
  });

  it("check what they get", () => {
    expect(() => events.getMaxListeners({} as never)).toThrow(invalidType);
    expect(() => events.setMaxListeners(1, {} as never)).toThrow(invalidType);
    expect(() => events.setMaxListeners(-1)).toThrow(
      expect.objectContaining({ code: "ERR_OUT_OF_RANGE" }),
    );
  });
});

describe("events.errorMonitor", () => {
  it("sees an error without handling it", () => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on(events.errorMonitor as never, (error: Error) => seen.push(`monitor ${error.message}`));
    expect(() => emitter.emit("error", new Error("one"))).toThrow("one");
    emitter.on("error", (error: Error) => seen.push(`handler ${error.message}`));
    emitter.emit("error", new Error("two"));
    expect(seen).toEqual(["monitor one", "monitor two", "handler two"]);
  });
});

describe("captureRejections", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("turns a rejected listener into an error event", async () => {
    const emitter = new EventEmitter({ captureRejections: true });
    const seen: string[] = [];
    emitter.on("error", (error: Error) => seen.push(error.message));
    emitter.on("work", async () => { throw new Error("rejected"); });
    emitter.emit("work");
    await settle();
    expect(seen).toEqual(["rejected"]);
  });

  it("calls the emitter's own handler when it has one", async () => {
    const emitter = new EventEmitter({ captureRejections: true });
    const seen: unknown[] = [];
    (emitter as unknown as Record<symbol, unknown>)[events.captureRejectionSymbol] =
      (error: Error, name: string, ...args: unknown[]) => seen.push([error.message, name, args]);
    emitter.on("work", async () => { throw new Error("rejected"); });
    emitter.emit("work", 1, 2);
    await settle();
    expect(seen).toEqual([["rejected", "work", [1, 2]]]);
  });
});

describe("events.addAbortListener", () => {
  it("calls the listener once, unless it is taken away first", () => {
    const controller = new AbortController();
    const seen: string[] = [];
    events.addAbortListener(controller.signal, () => seen.push("kept"));
    const taken = events.addAbortListener(controller.signal, () => seen.push("taken"));
    taken[Symbol.dispose]();
    controller.abort();
    controller.abort();
    expect(seen).toEqual(["kept"]);
  });

  it("calls it later when the signal is aborted already", async () => {
    const seen: string[] = [];
    events.addAbortListener(AbortSignal.abort(), () => seen.push("called"));
    expect(seen).toEqual([]);
    await null;
    expect(seen).toEqual(["called"]);
  });

  it("checks what it gets", () => {
    expect(() => events.addAbortListener({} as never, () => {})).toThrow(invalidType);
    expect(() => events.addAbortListener(new AbortController().signal, undefined as never)).toThrow(invalidType);
  });
});

describe("the listeners of an emitter", () => {
  const one = () => {};
  const two = () => {};

  it("are given as they were added, without what once() makes of them", () => {
    const emitter = new EventEmitter();
    emitter.once("a", one);
    emitter.on("a", two);
    expect(emitter.listeners("a")).toEqual([one, two]);
    expect(emitter.rawListeners("a")[0]).not.toBe(one);
    expect((emitter.rawListeners("a")[0] as any).listener).toBe(one);
  });

  it("go from the last one on, and their event with them", () => {
    const emitter = new EventEmitter();
    emitter.once("a", one);
    emitter.on("a", two);
    emitter.on("a", one);
    emitter.removeListener("a", one);
    expect(emitter.listeners("a")).toEqual([one, two]);
    emitter.off("a", one).off("a", two);
    expect(emitter.eventNames()).toEqual([]);
  });

  it("aren't shared through a prototype that is an emitter", () => {
    function Old(this: any) {
      (EventEmitter as any).call(this);
    }
    Old.prototype = new EventEmitter();
    const [first, second] = [new (Old as any)(), new (Old as any)()];
    first.on("a", one);
    expect([first.listenerCount("a"), second.listenerCount("a")]).toEqual([1, 0]);
  });

  it("are kept apart from a program's own properties", () => {
    // (restify's router has a _registry)
    const emitter: any = new EventEmitter();
    emitter._registry = { routes: 1 };
    emitter.on("a", one);
    expect(emitter._registry).toEqual({ routes: 1 });
    expect(emitter.listenerCount("a")).toBe(1);
  });
});

describe("an emitter, as packages look into it", () => {
  const one = () => {};
  const two = () => {};

  it("has its listeners in _events, and how many events in _eventsCount", () => {
    const emitter: any = new EventEmitter();
    expect([Object.getPrototypeOf(emitter._events), emitter._eventsCount, emitter._maxListeners]).toEqual([null, 0, undefined]);
    emitter.on("a", one);
    expect(emitter._events.a).toBe(one);
    emitter.prependListener("a", two).on("b", one);
    expect([emitter._events.a, emitter._eventsCount]).toEqual([[two, one], 2]);
    emitter.off("a", one).removeAllListeners("b");
    expect([emitter._events.a, emitter._eventsCount, emitter.eventNames()]).toEqual([two, 1, ["a"]]);
  });

  it("takes only functions as listeners", () => {
    const emitter: any = new EventEmitter();
    for (const method of ["on", "once", "prependListener", "prependOnceListener", "off"]) {
      expect(() => emitter[method]("a", "no function")).toThrow(invalidType);
    }
  });

  it("has once() go through the on() of a class", () => {
    const added: string[] = [];
    class Counting extends EventEmitter {
      on(name: string, listener: any): this {
        added.push(name);
        return super.on(name, listener);
      }
    }
    const emitter = new Counting();
    let calls = 0;
    emitter.once("a", () => calls++);
    emitter.emit("a");
    emitter.emit("a");
    expect([added, calls]).toEqual([["a"], 1]);
  });

  it("counts a listener by itself too", () => {
    const emitter: any = new EventEmitter();
    emitter.on("a", one).once("a", one).on("a", two);
    expect([emitter.listenerCount("a"), emitter.listenerCount("a", one), emitter.listenerCount("b", one)]).toEqual([3, 2, 0]);
  });

  it("warns once of a leak", async () => {
    const warnings: any[] = [];
    const warned = (warning: any) => warnings.push(warning);
    process.on("warning", warned);
    const emitter = new EventEmitter();
    emitter.setMaxListeners(1);
    for (let i = 0; i < 4; i++) emitter.on("a", () => {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    process.off("warning", warned);
    expect(warnings).toEqual([expect.objectContaining({ name: "MaxListenersExceededWarning", type: "a", count: 2, emitter })]);
    expect(warnings[0].message).toBe(
      "Possible EventEmitter memory leak detected. 2 a listeners added to [EventEmitter]. MaxListeners is 1. " +
        "Use emitter.setMaxListeners() to increase limit",
    );
  });
});

describe("an 'error' nobody listens for", () => {
  it("is thrown, also when it isn't an Error", () => {
    const problem = { a: 1 };
    expect(() => new EventEmitter().emit("error", problem)).toThrow(
      expect.objectContaining({ code: "ERR_UNHANDLED_ERROR", message: "Unhandled error. ({ a: 1 })", context: problem }),
    );
  });
});
