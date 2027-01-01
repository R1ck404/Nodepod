import { afterEach, describe, expect, it, vi } from "vitest";
import * as dc from "../polyfills/diagnostics_channel";
import { AsyncLocalStorage } from "../polyfills/async_hooks";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("diagnostics_channel", () => {
  it("gives messages to the subscribers of a name", () => {
    const seen: unknown[] = [];
    const listener = (message: unknown, name: string | symbol): void => void seen.push([message, name]);
    const channel = dc.channel("a");
    expect(dc.channel("a")).toBe(channel);
    expect(channel.hasSubscribers).toBe(false);
    dc.subscribe("a", listener);
    expect(dc.hasSubscribers("a")).toBe(true);
    channel.publish(1);
    expect(dc.unsubscribe("a", listener)).toBe(true);
    expect(dc.unsubscribe("a", listener)).toBe(false);
    channel.publish(2);
    expect(seen).toEqual([[1, "a"]]);
    expect(dc.hasSubscribers("unknown")).toBe(false);
    expect(() => dc.channel(1 as never)).toThrow(expect.objectContaining({ code: "ERR_INVALID_ARG_TYPE" }));
  });

  it("reports a subscriber's error later: the publisher goes on", () => {
    const later: Array<() => void> = [];
    vi.spyOn(globalThis, "queueMicrotask").mockImplementation((callback) => void later.push(callback));
    vi.spyOn(process, "nextTick").mockImplementation(((callback: () => void) => void later.push(callback)) as never);
    const seen: unknown[] = [];
    dc.subscribe("bad", () => {
      throw new Error("mine");
    });
    dc.subscribe("bad", (message) => void seen.push(message));
    dc.channel("bad").publish(1);
    expect(seen).toEqual([1]);
    expect(later).toHaveLength(1);
    expect(later[0]).toThrow("mine");
  });

  it("runs a function in the stores that are bound", () => {
    const channel = dc.channel("stores");
    const plain = new AsyncLocalStorage<unknown>();
    const changed = new AsyncLocalStorage<unknown>();
    channel.bindStore(plain);
    channel.bindStore(changed, (data) => ({ data }));
    const result = channel.runStores("m", function (this: unknown, ...args: unknown[]) {
      return [this, ...args, plain.getStore(), changed.getStore()];
    }, "self", 1, 2);
    expect(result).toEqual(["self", 1, 2, "m", { data: "m" }]);
    expect(channel.unbindStore(plain)).toBe(true);
    expect(channel.unbindStore(plain)).toBe(false);
  });

  describe("tracingChannel", () => {
    const trace = (name: string): { channel: dc.TracingChannel; events: string[] } => {
      const channel = dc.tracingChannel(name);
      const events: string[] = [];
      const note = (event: string) => (context: any): void =>
        void events.push([event, context.result, context.error?.message].filter((part) => part !== undefined).join(" "));
      channel.subscribe({
        start: note("start"),
        end: note("end"),
        asyncStart: note("asyncStart"),
        asyncEnd: note("asyncEnd"),
        error: note("error"),
      });
      return { channel, events };
    };

    it("follows a function", () => {
      const { channel, events } = trace("sync");
      expect(channel.traceSync((a: number) => a + 1, {}, null, 1)).toBe(2);
      expect(() => channel.traceSync(() => { throw new Error("no"); })).toThrow("no");
      expect(events).toEqual(["start", "end 2", "start", "error no", "end no"]);
    });

    it("follows a promise", async () => {
      const { channel, events } = trace("promise");
      expect(await channel.tracePromise(async () => "v")).toBe("v");
      await expect(channel.tracePromise(async () => { throw new Error("no"); })).rejects.toThrow("no");
      expect(events).toEqual([
        "start", "end", "asyncStart v", "asyncEnd v", "start", "end", "error no", "asyncStart no", "asyncEnd no",
      ]);
    });

    it("follows a callback", async () => {
      const { channel, events } = trace("callback");
      const work = (done: (error: Error | null, value?: string) => void): void => void setTimeout(() => done(null, "v"), 1);
      await new Promise<void>((resolve) => {
        channel.traceCallback(work, 0, {}, undefined, () => resolve());
      });
      expect(events).toEqual(["start", "end", "asyncStart v", "asyncEnd v"]);
    });
  });
});
