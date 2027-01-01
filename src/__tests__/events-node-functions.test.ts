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
