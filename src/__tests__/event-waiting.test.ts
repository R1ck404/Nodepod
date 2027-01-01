import { describe, expect, it } from "vitest";
import events from "../polyfills/events";

const { EventEmitter, once, on, getEventListeners } = events as any;
const abortedWith = { name: "AbortError", code: "ABORT_ERR" };

describe("events.once", () => {
  it("gives the arguments of the event and stops listening", async () => {
    const emitter = new EventEmitter();
    const waiting = once(emitter, "x");
    emitter.emit("x", 1, 2);
    expect(await waiting).toEqual([1, 2]);
    expect([emitter.listenerCount("x"), emitter.listenerCount("error")]).toEqual([0, 0]);
  });

  it("rejects with an error, unless that is what it waits for", async () => {
    const emitter = new EventEmitter();
    const failed = once(emitter, "x");
    emitter.emit("error", new Error("no"));
    await expect(failed).rejects.toThrow("no");
    const waiting = once(emitter, "error");
    emitter.emit("error", new Error("yes"));
    expect((await waiting)[0].message).toBe("yes");
  });

  it("stops with its signal", async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    const waiting = once(emitter, "x", { signal: controller.signal });
    controller.abort("why");
    await expect(waiting).rejects.toMatchObject({ ...abortedWith, cause: "why" });
    expect([emitter.listenerCount("x"), emitter.listenerCount("error")]).toEqual([0, 0]);
    await expect(once(emitter, "x", { signal: controller.signal })).rejects.toMatchObject(abortedWith);
    await expect(once(emitter, "x", { signal: 1 })).rejects.toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
  });

  it("takes an EventTarget", async () => {
    const target = new EventTarget();
    const waiting = once(target, "x");
    const event = new Event("x");
    target.dispatchEvent(event);
    expect((await waiting)[0]).toBe(event);
    await expect(once({}, "x")).rejects.toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
  });
});

describe("events.on", () => {
  it("gives what was emitted before its signal aborts, then rejects", async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    const seen: unknown[] = [];
    const reading = (async () => {
      for await (const [value] of on(emitter, "x", { signal: controller.signal })) seen.push(value);
    })();
    emitter.emit("x", 1);
    emitter.emit("x", 2);
    controller.abort();
    await expect(reading).rejects.toMatchObject(abortedWith);
    expect(seen).toEqual([1, 2]);
    expect([emitter.listenerCount("x"), emitter.listenerCount("error")]).toEqual([0, 0]);
    expect(() => on(emitter, "x", { signal: controller.signal })).toThrow("aborted");
  });

  it("ends after one of the events in `close`", async () => {
    const emitter = new EventEmitter();
    const reading = (async () => {
      const seen: unknown[] = [];
      for await (const [value] of on(emitter, "x", { close: ["end", "close"] })) seen.push(value);
      return seen;
    })();
    emitter.emit("x", 1);
    await Promise.resolve();
    emitter.emit("x", 2);
    emitter.emit("end");
    emitter.emit("x", 3);
    expect(await reading).toEqual([1, 2]);
  });

  it("pauses an emitter that is ahead of the reader", async () => {
    const calls: string[] = [];
    const emitter = Object.assign(new EventEmitter(), {
      pause: () => calls.push("pause"),
      resume: () => calls.push("resume"),
    });
    const iterator = on(emitter, "x", { highWaterMark: 2, lowWaterMark: 1 });
    for (let i = 0; i < 4; i++) emitter.emit("x", i);
    expect(calls).toEqual(["pause"]);
    for (let i = 0; i < 4; i++) expect((await iterator.next()).value).toEqual([i]);
    expect(calls).toEqual(["pause", "resume"]);
    await iterator.return();
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });

  it("rejects once with an error of the emitter, after what came before", async () => {
    const emitter = new EventEmitter();
    const iterator = on(emitter, "x");
    emitter.emit("x", 1);
    emitter.emit("error", new Error("no"));
    expect((await iterator.next()).value).toEqual([1]);
    await expect(iterator.next()).rejects.toThrow("no");
    expect((await iterator.next()).done).toBe(true);
  });
});

it("getEventListeners takes an EventTarget", () => {
  expect(getEventListeners(new AbortController().signal, "abort")).toEqual([]);
});
