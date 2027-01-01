import { describe, it, expect } from "vitest";
import { EventEmitter } from "../polyfills/events";
import * as streams from "../polyfills/stream";

const { Stream, Readable, Writable, Duplex, Transform, PassThrough, promises } = streams as any;

const code = (code: string) => expect.objectContaining({ code });
const aborted = expect.objectContaining({ name: "AbortError", code: "ABORT_ERR" });
const wait = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const numbers = (count: number) => Readable.from(Array.from({ length: count }, (_, i) => i + 1));

/** A stream that keeps what is written to it. */
function sink(options?: object): any {
  const got: unknown[] = [];
  const stream = new Writable({
    objectMode: true,
    write(chunk: unknown, _encoding: string, callback: () => void) {
      got.push(chunk);
      setTimeout(callback, 0);
    },
    ...options,
  });
  return Object.assign(stream, { got });
}

/** The names of what it emits, in order. */
function record(stream: any, ...names: string[]): string[] {
  const events: string[] = [];
  for (const name of names) stream.on(name, (value: any) => events.push(value instanceof Error ? `${name} ${value.message}` : name));
  return events;
}

async function collect(stream: any): Promise<unknown[]> {
  const chunks: unknown[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe("the classes of stream", () => {
  it("inherit from each other", () => {
    expect(new Transform()).toBeInstanceOf(Duplex);
    expect(new PassThrough()).toBeInstanceOf(Transform);
    expect(new Duplex()).toBeInstanceOf(Readable);
    expect(new Duplex()).toBeInstanceOf(Writable);
    expect(new Writable()).toBeInstanceOf(Stream);
    expect(new Writable()).toBeInstanceOf(EventEmitter);
    expect(new Writable()).not.toBeInstanceOf(Readable);
    expect(new Readable()).not.toBeInstanceOf(Writable);
    class Mine extends Writable {}
    expect(new Duplex()).not.toBeInstanceOf(Mine);
  });

  it("take one chunk at a time, in order", async () => {
    const log: string[] = [];
    const stream = new Writable({
      write(chunk: unknown, _encoding: string, callback: () => void) {
        log.push(`start ${chunk}`);
        setTimeout(() => {
          log.push(`done ${chunk}`);
          callback();
        }, 2);
      },
      final(callback: () => void) {
        log.push("final");
        callback();
      },
    });
    stream.write("a");
    stream.write("b");
    stream.end("c");
    await promises.finished(stream);
    expect(log).toEqual(["start a", "done a", "start b", "done b", "start c", "done c", "final"]);
  });

  it("hold writes back while corked, and give them together", async () => {
    const batches: string[][] = [];
    const stream = new Writable({
      writev(chunks: Array<{ chunk: unknown }>, callback: () => void) {
        batches.push(chunks.map(({ chunk }) => String(chunk)));
        callback();
      },
    });
    stream.cork();
    stream.write("a");
    stream.write("b");
    expect(batches).toEqual([]);
    expect(stream.writableLength).toBe(2);
    stream.uncork();
    stream.write("c");
    stream.cork();
    stream.end("d");
    await promises.finished(stream);
    expect(batches).toEqual([["a", "b"], ["c"], ["d"]]);
  });

  it("tell when there is room again", async () => {
    const stream = sink({ objectMode: false, highWaterMark: 3 });
    const events = record(stream, "drain");
    expect([stream.write("ab"), stream.write("c"), stream.write("d")]).toEqual([true, false, false]);
    expect(stream.writableNeedDrain).toBe(true);
    await wait(60);
    expect(events).toEqual(["drain"]);
    expect(stream.writableNeedDrain).toBe(false);
  });

  it("end with an error when a write fails", async () => {
    const stream = new Writable({
      write(_chunk: unknown, _encoding: string, callback: (error: Error) => void) {
        setTimeout(() => callback(new Error("full")), 1);
      },
    });
    const events = record(stream, "error", "close", "finish");
    const told: string[] = [];
    stream.write("a", (error: Error) => told.push(error.message));
    stream.write("b", (error: Error) => told.push(error.message));
    await wait(20);
    expect(events).toEqual(["error full", "close"]);
    expect(told).toEqual(["full", "full"]);
    expect(stream.destroyed).toBe(true);
  });

  it("open first when they have something to open", async () => {
    const log: string[] = [];
    const stream = new Writable({
      construct(callback: () => void) {
        setTimeout(() => {
          log.push("open");
          callback();
        }, 2);
      },
      write(chunk: unknown, _encoding: string, callback: () => void) {
        log.push(String(chunk));
        callback();
      },
    });
    stream.end("a");
    await promises.finished(stream);
    expect(log).toEqual(["open", "a"]);

    const failing = new Readable({
      construct(callback: (error: Error) => void) {
        callback(new Error("no such thing"));
      },
      read() {
        log.push("read");
      },
    });
    await expect(collect(failing)).rejects.toThrow("no such thing");
    expect(log).toHaveLength(2);
  });

  it("can lack one side, or end both together", async () => {
    const writes = new Duplex({ readable: false, write: (_c: unknown, _e: string, callback: () => void) => callback() });
    expect([writes.readable, writes.readableEnded]).toEqual([false, true]);
    writes.end("x");
    await promises.finished(writes);
    expect(writes.destroyed).toBe(true);

    const both = new Duplex({ allowHalfOpen: false, read() {}, write: (_c: unknown, _e: string, callback: () => void) => callback() });
    const events = record(both, "end", "finish", "close");
    both.resume();
    both.push(null);
    await wait();
    expect(events).toEqual(["end", "finish", "close"]);
  });

  it("stop when their signal aborts", async () => {
    const controller = new AbortController();
    const stream = new Readable({ read() {}, signal: controller.signal });
    setTimeout(() => controller.abort(new Error("why")), 1);
    const error: any = await collect(stream).catch((problem) => problem);
    expect(error).toEqual(aborted);
    expect(error.cause.message).toBe("why");
  });

  it("let someone listen after destroy()", async () => {
    const stream = new Readable({ read() {} });
    stream.destroy(new Error("late"));
    expect(stream.destroyed).toBe(true);
    const events = record(stream, "error", "close");
    await wait();
    expect(events).toEqual(["error late", "close"]);
  });

  it("make a transform wait until someone reads", async () => {
    const seen: string[] = [];
    const stream = new Transform({
      readableHighWaterMark: 2,
      transform(chunk: unknown, _encoding: string, callback: (error: null, chunk: unknown) => void) {
        seen.push(String(chunk));
        callback(null, chunk);
      },
    });
    for (const chunk of ["aa", "bb", "cc"]) stream.write(chunk);
    await wait();
    expect(seen).toEqual(["aa"]);
    stream.end();
    expect((await collect(stream)).join("")).toBe("aabbcc");
  });
});

describe("reading from a stream", () => {
  it("gives text that isn't cut inside a character", async () => {
    const stream = new Readable({ read() {}, encoding: "utf8" });
    for (const byte of Buffer.from("aé€😀")) stream.push(Buffer.from([byte]));
    stream.push(null);
    expect((await collect(stream)).join("")).toBe("aé€😀");

    const late = new Readable({ read() {} });
    late.push(Buffer.from("é"));
    late.setEncoding("hex");
    late.push(Buffer.from("a"));
    expect([late.readableEncoding, late.readableLength, late.read(3), late.read()]).toEqual(["hex", 6, "c3a", "961"]);
  });

  it("gives as much as was asked, or nothing yet", () => {
    const stream = new Readable({ read() {} });
    stream.push("abc");
    stream.push("def");
    expect(String(stream.read(2))).toBe("ab");
    expect(String(stream.read(3))).toBe("cde");
    expect(stream.read(5)).toBeNull();
    expect(String(stream.read())).toBe("f");
    stream.push("end");
    stream.push(null);
    expect(String(stream.read(5))).toBe("end");
  });

  it("asks the source only for what is used", async () => {
    let asked = 0;
    const stream = new Readable({
      objectMode: true,
      read() {
        this.push(++asked);
      },
    });
    for await (const value of stream) if (value === 3) break;
    expect(asked).toBeLessThan(10);
    expect(stream.destroyed).toBe(true);
  });

  it("asks a source again that had nothing", async () => {
    let asked = 0;
    const stream = new Readable({
      read() {
        asked++;
        this.push(asked < 3 ? "" : asked === 3 ? "x" : null);
      },
    });
    expect((await collect(stream)).map(String)).toEqual(["x"]);
  });

  it("fails when the stream is destroyed before its end", async () => {
    const stream = new Readable({ read() {} });
    setTimeout(() => stream.destroy(), 1);
    await expect(collect(stream)).rejects.toEqual(code("ERR_STREAM_PREMATURE_CLOSE"));
    const failing = new Readable({
      read() {
        throw new Error("can't read");
      },
    });
    await expect(collect(failing)).rejects.toThrow("can't read");
  });

  it("can go on after the loop", async () => {
    const stream = numbers(5);
    for await (const value of stream.iterator({ destroyOnReturn: false })) if (value === 2) break;
    expect(stream.destroyed).toBe(false);
    expect(await stream.toArray()).toEqual([3, 4, 5]);
  });

  it("waits for all targets of pipe(), and lets go of one that closes", async () => {
    const source = new Readable({ read() {} });
    const fast = sink({ objectMode: false });
    const slow = sink({
      objectMode: false,
      highWaterMark: 1,
      write(chunk: unknown, _encoding: string, callback: () => void) {
        slow.got.push(chunk);
        setTimeout(callback, 10);
      },
    });
    const events = record(slow, "pipe", "unpipe");
    source.pipe(fast);
    source.pipe(slow);
    source.push("1");
    source.push("2");
    await wait(3);
    expect([fast.got.map(String), slow.got.map(String)]).toEqual([["1"], ["1"]]);
    await wait(30);
    expect([fast.got.map(String), slow.got.map(String)]).toEqual([["1", "2"], ["1", "2"]]);
    slow.destroy();
    await wait();
    source.push("3");
    source.push(null);
    await promises.finished(fast);
    expect(fast.got.map(String)).toEqual(["1", "2", "3"]);
    expect(events).toEqual(["pipe", "unpipe"]);
  });
});

describe("Readable.from", () => {
  it("reads any iterable, in object mode", async () => {
    expect(await collect(Readable.from(["a", { b: 1 }, 5]))).toEqual(["a", { b: 1 }, 5]);
    expect(await collect(Readable.from((async function* () { yield 1; yield 2; })()))).toEqual([1, 2]);
    expect(await collect(Readable.from("hello"))).toEqual(["hello"]);
    expect(() => Readable.from(5)).toThrow(code("ERR_INVALID_ARG_TYPE"));
  });

  it("takes from an endless one what is asked, and closes it", async () => {
    let closed = false;
    const endless = (function* () {
      try {
        for (let i = 1; ; i++) yield i;
      } finally {
        closed = true;
      }
    })();
    const seen: unknown[] = [];
    for await (const value of Readable.from(endless)) {
      seen.push(value);
      if (seen.length === 3) break;
    }
    await wait();
    expect(seen).toEqual([1, 2, 3]);
    expect(closed).toBe(true);
  });

  it("fails as its source does", async () => {
    const source = (async function* () {
      yield 1;
      throw new Error("boom");
    })();
    await expect(collect(Readable.from(source))).rejects.toThrow("boom");
  });
});

describe("the array functions of a stream", () => {
  it("make another stream", async () => {
    expect(await numbers(4).map((n: number) => n * 2).toArray()).toEqual([2, 4, 6, 8]);
    expect(await numbers(6).filter((n: number) => n % 2).toArray()).toEqual([1, 3, 5]);
    expect(await numbers(3).flatMap((n: number) => [n, n]).toArray()).toEqual([1, 1, 2, 2, 3, 3]);
    expect(await numbers(5).drop(3).toArray()).toEqual([4, 5]);
    expect(await numbers(5).take(2).toArray()).toEqual([1, 2]);
    expect(numbers(1).map((n: number) => n)).toBeInstanceOf(Readable);
  });

  it("keep the order when several run at once", async () => {
    let busy = 0;
    let most = 0;
    const slow = async (n: number) => {
      most = Math.max(most, ++busy);
      await wait(6 - n);
      busy--;
      return n * 2;
    };
    expect(await numbers(4).map(slow, { concurrency: 2 }).toArray()).toEqual([2, 4, 6, 8]);
    expect(most).toBe(2);
  });

  it("give an answer", async () => {
    expect(await numbers(4).reduce((a: number, b: number) => a + b)).toBe(10);
    expect(await numbers(0).reduce((a: number, b: number) => a + b, 7)).toBe(7);
    await expect(numbers(0).reduce((a: number) => a)).rejects.toEqual(code("ERR_MISSING_ARGS"));
    expect(await numbers(3).some((n: number) => n > 2)).toBe(true);
    expect(await numbers(3).every((n: number) => n > 2)).toBe(false);
    expect(await numbers(3).find((n: number) => n > 1)).toBe(2);
    const seen: number[] = [];
    await numbers(3).forEach((n: number) => void seen.push(n));
    expect(seen).toEqual([1, 2, 3]);
  });

  it("stop at an error or an abort", async () => {
    const fails = (n: number) => {
      if (n === 2) throw new Error("two");
      return n;
    };
    await expect(numbers(3).map(fails).toArray()).rejects.toThrow("two");
    await expect(numbers(3).toArray({ signal: AbortSignal.abort() })).rejects.toEqual(aborted);
    expect(() => numbers(1).map(5)).toThrow(code("ERR_INVALID_ARG_TYPE"));
    expect(() => numbers(1).map(fails, { concurrency: 0 })).toThrow(code("ERR_OUT_OF_RANGE"));
  });
});

describe("pipeline", () => {
  const { pipeline } = promises;

  it("joins streams, functions, iterables and web streams", async () => {
    const target = sink();
    await pipeline(
      [1, 2, 3],
      async function* (source: AsyncIterable<number>) {
        for await (const n of source) yield n * 10;
      },
      new PassThrough({ objectMode: true }),
      target,
    );
    expect(target.got).toEqual([10, 20, 30]);
    expect(target.writableFinished).toBe(true);

    const written: unknown[] = [];
    await pipeline(numbers(2), new WritableStream({ write: (chunk) => void written.push(chunk) }));
    expect(written).toEqual([1, 2]);
  });

  it("gives what the last function returns", async () => {
    const sum = async (source: AsyncIterable<number>) => {
      let total = 0;
      for await (const n of source) total += n;
      return total;
    };
    expect(await pipeline(numbers(4), sum)).toBe(10);
    const told = await new Promise((resolve) => (streams as any).pipeline(numbers(4), sum, (...args: unknown[]) => resolve(args)));
    expect(told).toEqual([undefined, 10]);
  });

  it("ends all streams when one fails", async () => {
    const source = numbers(3);
    const middle = new Transform({
      objectMode: true,
      transform: (_chunk: unknown, _encoding: string, callback: (error: Error) => void) => callback(new Error("broken")),
    });
    const target = sink();
    target.on("error", () => {});
    await expect(pipeline(source, middle, target)).rejects.toThrow("broken");
    expect([source.destroyed, middle.destroyed, target.destroyed]).toEqual([true, true, true]);
  });

  it("fails when a stream closes early, and when it is aborted", async () => {
    const idle = () => new Readable({ read() {} });
    const source = idle();
    setTimeout(() => source.destroy(), 1);
    await expect(pipeline(source, sink())).rejects.toEqual(code("ERR_STREAM_PREMATURE_CLOSE"));

    const controller = new AbortController();
    const target = sink();
    setTimeout(() => controller.abort(), 1);
    await expect(pipeline(idle(), target, { signal: controller.signal })).rejects.toEqual(aborted);
    expect(target.destroyed).toBe(true);
  });

  it("can leave the last stream open", async () => {
    const target = sink();
    await pipeline(numbers(2), target, { end: false });
    expect(target.writableEnded).toBe(false);
    target.end(3);
    await promises.finished(target);
    expect(target.got).toEqual([1, 2, 3]);
  });

  it("refuses what it can't join", () => {
    expect(() => (streams as any).pipeline(numbers(1), sink())).toThrow(code("ERR_INVALID_ARG_TYPE"));
    expect(() => (streams as any).pipeline(numbers(1), () => {})).toThrow(code("ERR_MISSING_ARGS"));
  });
});

describe("finished", () => {
  const { finished } = promises;

  it("waits for both sides of a stream", async () => {
    const stream = new PassThrough();
    const events = record(stream, "finish", "end");
    stream.end("x");
    setTimeout(() => stream.resume(), 5);
    await finished(stream);
    expect(events).toEqual(["finish", "end"]);
  });

  it("tells about a stream that is done already", async () => {
    const stream = numbers(1).resume();
    await wait();
    await finished(stream);
    const broken = new Readable().on("error", () => {});
    broken.destroy(new Error("old"));
    await wait();
    await expect(finished(broken)).rejects.toThrow("old");
  });

  it("stops listening when asked", async () => {
    const stream = numbers(1);
    let calls = 0;
    (streams as any).finished(stream, () => calls++)();
    expect(stream.listenerCount("end") + stream.listenerCount("close")).toBe(0);
    stream.resume();
    await wait();
    expect(calls).toBe(0);
  });
});

describe("compose and Duplex.from", () => {
  const { compose } = streams as any;
  const mark = (text: string) =>
    async function* (source: AsyncIterable<unknown>) {
      for await (const chunk of source) yield chunk + text;
    };

  it("make one stream of several", async () => {
    const stream = compose(mark("1"), mark("2"));
    stream.end("x");
    expect(await stream.toArray()).toEqual(["x12"]);
    expect(await Readable.from(["a", "b"]).compose(mark("!")).toArray()).toEqual(["a!", "b!"]);
    expect(() => compose(new Writable(), new PassThrough())).toThrow(code("ERR_INVALID_ARG_VALUE"));
  });

  it("make a stream of what can be read or written", async () => {
    const target = sink();
    const stream = Duplex.from({ readable: numbers(2), writable: target });
    stream.end("in");
    expect(await stream.toArray()).toEqual([1, 2]);
    expect(target.got.map(String)).toEqual(["in"]);
    expect(await Duplex.from(Promise.resolve("later")).toArray()).toEqual(["later"]);
    const same = new PassThrough();
    expect(Duplex.from(same)).toBe(same);
  });
});

describe("web streams", () => {
  it("can be made from a stream", async () => {
    const source = new Readable({ read() {} });
    source.push("hi");
    source.push(null);
    const reader = Readable.toWeb(source).getReader();
    expect(Buffer.from((await reader.read()).value).toString()).toBe("hi");
    expect((await reader.read()).done).toBe(true);

    const objects = Readable.toWeb(Readable.from([{ a: 1 }])).getReader();
    expect((await objects.read()).value).toEqual({ a: 1 });

    const target = sink();
    const writer = Writable.toWeb(target).getWriter();
    await writer.write("a");
    await writer.close();
    expect(target.got).toEqual(["a"]);
    expect(target.writableFinished).toBe(true);
  });

  it("read no more than there is room for", async () => {
    let asked = 0;
    const source = new Readable({
      objectMode: true,
      highWaterMark: 2,
      read() {
        setTimeout(() => this.push(++asked), 0);
      },
    });
    const reader = Readable.toWeb(source).getReader();
    await reader.read();
    await wait(50);
    expect(asked).toBeLessThan(10);
    await reader.cancel();
    expect(source.destroyed).toBe(true);
  });

  it("can be used as a stream", async () => {
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue("a");
        controller.enqueue(5);
        controller.close();
      },
    });
    expect(await Readable.fromWeb(source, { objectMode: true }).toArray()).toEqual(["a", 5]);
    expect(() => Readable.fromWeb({})).toThrow(code("ERR_INVALID_ARG_TYPE"));

    const upper = new TransformStream({
      transform: (chunk, controller) => controller.enqueue(String(chunk).toUpperCase()),
    });
    const both = Duplex.fromWeb(upper, { objectMode: true });
    both.end("x");
    expect(await both.toArray()).toEqual(["X"]);
  });
});

describe("_readableState", () => {
  it("can be read and changed, as packages do", () => {
    const stream = new Readable({ read() {} });
    stream._readableState.objectMode = true;
    stream.push({ a: 1 });
    expect(stream.read()).toEqual({ a: 1 });
    expect(stream.readableObjectMode).toBe(true);

    const text = new Readable({ encoding: "utf8", read() {} });
    text.push("x");
    expect([text._readableState.encoding, text._readableState.length]).toEqual(["utf8", 1]);
    expect([...text._readableState.buffer]).toEqual(["x"]);
  });
});

it("makes streams without `new` too", () => {
  const upper = (Transform as any)({ transform: (chunk: any, _: any, done: any) => done(null, `${chunk}`.toUpperCase()) });
  upper.end("a");
  expect(String(upper.read())).toBe("A");
  for (const Type of [Readable, Writable, Duplex, PassThrough] as any[]) {
    expect(Type() instanceof Type).toBe(true);
    // (as in `stream.PassThrough()`)
    expect({ Type }.Type() instanceof Type).toBe(true);
  }
});
