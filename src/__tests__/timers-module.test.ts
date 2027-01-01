import { describe, expect, it, vi } from "vitest";
import * as timers from "../polyfills/timers";

const settled = (promise: Promise<unknown>): Promise<unknown> => promise.then((value) => value, (error) => error);
const pause = (ms: number): Promise<void> => new Promise((resolve) => void timers.setTimeout(resolve, ms));

describe("timers", () => {
  it("are objects as in Node, with the callback's `this`", async () => {
    let self: unknown;
    const timer = timers.setTimeout(function (this: unknown) {
      self = this;
    }, 1);
    expect(timer.constructor.name).toBe("Timeout");
    expect(timer.hasRef()).toBe(true);
    expect(timer.unref()).toBe(timer);
    expect(timer.hasRef()).toBe(false);
    expect(timer.ref()).toBe(timer);
    await pause(5);
    expect(self).toBe(timer);

    const immediate = timers.setImmediate(function (this: unknown, ...args: unknown[]) {
      self = [this, ...args];
    }, 1, "b");
    expect(immediate.constructor.name).toBe("Immediate");
    await pause(5);
    expect(self).toEqual([immediate, 1, "b"]);
  });

  it("can be cleared by object, number or text, and closed", async () => {
    let calls = 0;
    const start = (): timers.Timeout => timers.setTimeout(() => calls++, 1);
    timers.clearTimeout(start());
    timers.clearTimeout(+start());
    timers.clearTimeout(String(+start()));
    timers.clearInterval(start());
    start().close();
    const disposed = start();
    (disposed as unknown as Record<symbol, () => void>)[(Symbol as { dispose?: symbol }).dispose!]();
    timers.clearTimeout(undefined);
    timers.clearTimeout({} as never);
    await pause(10);
    expect(calls).toBe(0);
  });

  it("run again after refresh(), also from their own callback", async () => {
    let calls = 0;
    const timer = timers.setTimeout(() => {
      if (++calls < 3) timer.refresh();
    }, 1);
    await vi.waitFor(() => expect(calls).toBe(3));
    await pause(5);
    expect(calls).toBe(3);
  });

  it("need a function", () => {
    for (const start of [timers.setTimeout, timers.setInterval, timers.setImmediate]) {
      expect(() => start("code" as never)).toThrow(
        expect.objectContaining({
          code: "ERR_INVALID_ARG_TYPE",
          message: 'The "callback" argument must be of type function. Received type string (\'code\')',
        }),
      );
    }
  });
});

describe("timers/promises", () => {
  const { setTimeout, setImmediate, setInterval, scheduler } = timers.promises;

  it("give their value and check what they're given", async () => {
    expect(await setTimeout(1, "a")).toBe("a");
    expect(await setImmediate("b")).toBe("b");
    expect(await settled(setTimeout(1, 0, 1 as never))).toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
    expect(await settled(setTimeout(1, 0, { signal: {} as never }))).toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
    expect(await settled(setTimeout(1, 0, { ref: 1 as never }))).toMatchObject({ code: "ERR_INVALID_ARG_TYPE" });
  });

  it("abort with the reason as the cause", async () => {
    const controller = new AbortController();
    const waiting = [
      settled(setTimeout(1000, 0, { signal: controller.signal })),
      settled(setImmediate(0, { signal: AbortSignal.abort("early") })),
      settled(scheduler.wait(1000, { signal: controller.signal })),
      settled(setInterval(1000, 0, { signal: controller.signal }).next()),
    ];
    controller.abort("stop");
    const errors = (await Promise.all(waiting)) as Array<Error & { code: string }>;
    for (const error of errors) expect(error).toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
    expect(errors.map((error) => error.cause)).toEqual(["stop", "early", "stop", "stop"]);
  });

  it("have a scheduler", async () => {
    expect(await scheduler.yield()).toBe(undefined);
    expect(await scheduler.wait(1)).toBe(undefined);
  });
});
