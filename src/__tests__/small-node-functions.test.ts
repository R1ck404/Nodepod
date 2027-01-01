import { describe, it, expect } from "vitest";
import buffer from "../polyfills/buffer";
import childProcess from "../polyfills/child_process";
import path from "../polyfills/path";
import timers from "../polyfills/timers";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("timers.enroll, active and unenroll", () => {
  it("make a timer of any object", async () => {
    const calls: unknown[] = [];
    const item = { _onTimeout() { calls.push(this); } } as { _onTimeout(): void; _idleTimeout?: number };
    timers.active(item);
    timers.enroll(item, 5);
    expect(item._idleTimeout).toBe(5);
    await wait(25);
    expect(calls).toEqual([]);
    timers.active(item);
    timers.active(item);
    await wait(40);
    expect(calls).toEqual([item]);
    timers.active(item);
    timers.unenroll(item);
    timers.active(item);
    await wait(25);
    expect(calls).toHaveLength(1);
    expect(item._idleTimeout).toBe(-1);
  });

  it("only take a real time", () => {
    expect(() => timers.enroll({}, "5" as never)).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
    expect(() => timers.enroll({}, -1)).toThrow(
      expect.objectContaining({
        code: "ERR_OUT_OF_RANGE",
        message: 'The value of "msecs" is out of range. It must be a non-negative finite number. Received -1',
      }),
    );
  });
});

describe("path", () => {
  it("has toNamespacedPath and both kinds of path in each other", () => {
    expect(path.posix.toNamespacedPath("/a/b")).toBe("/a/b");
    expect(path.posix.win32).toBe(path.win32);
    expect(path.win32.posix).toBe(path.posix);
    expect(path.win32.win32).toBe(path.win32);
    expect(path.posix.posix).toBe(path.posix);
  });
});

describe("buffer and child_process", () => {
  it("have the constant and the class", () => {
    expect(buffer.kStringMaxLength).toBe(536870888);
    expect(childProcess.ChildProcess.name).toBe("ChildProcess");
  });
});
