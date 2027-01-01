import { describe, it, expect, vi } from "vitest";
import {
  Readable,
  Writable,
  Transform,
  PassThrough,
  finished,
} from "../polyfills/stream";

describe("Readable", () => {
  it("closes after end when EOF is pushed to a flowing stream", async () => {
    // how a child process's stdout ends: data first, then push(null)
    const r = new Readable();
    const events: string[] = [];
    r.on("data", () => events.push("data"));
    r.on("end", () => events.push("end"));
    r.on("close", () => events.push("close"));
    r.push("chunk");
    await new Promise((res) => setTimeout(res, 0));
    r.push(null);
    await new Promise((res) => setTimeout(res, 0));
    expect(events).toEqual(["data", "end", "close"]);
  });

  it("keeps a duplex open while its writable side is still open", async () => {
    const p = new PassThrough();
    const events: string[] = [];
    p.on("data", () => {});
    p.on("end", () => events.push("end"));
    p.on("close", () => events.push("close"));
    p.push(null);
    await new Promise((res) => setTimeout(res, 0));
    expect(events).toEqual(["end"]);
    expect(p.destroyed).toBe(false);
  });

  it("push() queues data, data event fires in flowing mode, a little later", async () => {
    const r = new Readable({ read() {} });
    const chunks: string[] = [];
    r.on("data", (chunk: any) => chunks.push(String(chunk)));
    r.push("hello");
    r.push(null);
    expect(chunks).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chunks).toEqual(["hello"]);
  });

  it("emits 'end' event after null push", async () => {
    const r = new Readable({ read() {} });
    const endPromise = new Promise<void>((resolve) => r.on("end", resolve));
    r.on("data", () => {});
    r.push("data");
    r.push(null);
    await endPromise;
  });

  it("pause() and resume() control flow", () => {
    const r = new Readable({ read() {} });
    r.on("data", () => {});
    r.pause();
    expect(r.isPaused()).toBe(true);
    r.resume();
    expect(r.isPaused()).toBe(false);
  });
});

describe("Writable", () => {
  it("write() calls _write internally", () => {
    const chunks: string[] = [];
    const w = new Writable({
      write(chunk: any, _enc: string, cb: () => void) {
        chunks.push(String(chunk));
        cb();
      },
    });
    w.write("hello");
    w.end();
    expect(chunks).toContain("hello");
  });

  it("emits 'finish' event after end()", async () => {
    const w = new Writable({
      write(_chunk: any, _enc: string, cb: () => void) {
        cb();
      },
    });
    const finishPromise = new Promise<void>((resolve) =>
      w.on("finish", resolve),
    );
    w.end("done");
    await finishPromise;
  });

  it("end() with data writes then finishes", () => {
    const chunks: string[] = [];
    const w = new Writable({
      write(chunk: any, _enc: string, cb: () => void) {
        chunks.push(String(chunk));
        cb();
      },
    });
    w.end("final");
    expect(chunks).toContain("final");
  });
});

describe("Transform", () => {
  it("transforms data through _transform", () => {
    const t = new Transform({
      transform(chunk: any, _enc: string, cb: (err: null, data: string) => void) {
        cb(null, String(chunk).toUpperCase());
      },
    });
    const chunks: string[] = [];
    t.on("data", (chunk: any) => chunks.push(String(chunk)));
    t.write("hello");
    t.end();
    expect(chunks).toContain("HELLO");
  });
});

describe("PassThrough", () => {
  it("passes data through unchanged", () => {
    const pt = new PassThrough();
    const chunks: string[] = [];
    pt.on("data", (chunk: any) => chunks.push(String(chunk)));
    pt.write("data");
    pt.end();
    expect(chunks).toContain("data");
  });

  // fast-glob's static-pattern reader (prettier's file expansion): the
  // PassThrough's own _write takes each chunk, pushes the entry it resolves
  // and ends the stream. Writes skipped it, so 'end' never came and
  // `prettier file.js` exited without output.
  it("hands writes to a _write of its own", async () => {
    const stream = new PassThrough({ objectMode: true });
    const paths = ["a.js", "b.js"];
    (stream as any)._write = (index: number, _enc: string, done: () => void) => {
      Promise.resolve({ path: paths[index] }).then((entry) => {
        stream.push(entry);
        if (index === paths.length - 1) stream.end();
        done();
      });
    };
    for (let i = 0; i < paths.length; i++) stream.write(i);
    const entries = await new Promise<unknown[]>((resolve, reject) => {
      const seen: unknown[] = [];
      stream.once("error", reject);
      stream.on("data", (entry: unknown) => seen.push(entry));
      stream.once("end", () => resolve(seen));
    });
    expect(entries).toEqual([{ path: "a.js" }, { path: "b.js" }]);
  });
});

describe("pipe integration", () => {
  it("Readable.pipe(Writable) transfers all data", async () => {
    const r = new Readable({ read() {} });
    const collected: string[] = [];
    const w = new Writable({
      write(chunk: any, _enc: string, cb: () => void) {
        collected.push(String(chunk));
        cb();
      },
    });

    r.pipe(w);
    r.push("chunk1");
    r.push("chunk2");
    r.push(null);

    await new Promise<void>((resolve) => w.on("finish", resolve));
    expect(collected.join("")).toBe("chunk1chunk2");
  });

  // Vitest 5's renderer swaps process.stdout.write for one that returns
  // nothing; a worker's output piped there must still flow and end
  it("keeps flowing when the destination's write returns undefined", async () => {
    const source = new PassThrough();
    const written: string[] = [];
    const dest = { write: (chunk: unknown) => void written.push(String(chunk)), end() {}, on() {}, once() {}, emit() {} };
    source.pipe(dest, { end: false });
    const ended = new Promise<void>((resolve) => source.once("end", resolve));
    source.write("a");
    source.write("b");
    source.end();
    await ended;
    expect(written.join("")).toBe("ab");
  });
});

describe("async iteration", () => {
  it("Readable supports for-await-of", async () => {
    const r = new Readable({ read() {} });

    queueMicrotask(() => {
      r.push("a");
      r.push("b");
      r.push(null);
    });

    const chunks: string[] = [];
    for await (const chunk of r) {
      chunks.push(String(chunk));
    }
    expect(chunks).toEqual(["a", "b"]);
  });
});

describe("Node parity", () => {
  it("read(0) returns null without draining the buffer", () => {
    const r = new Readable({ read() {} });
    r.pause();
    r.push("hello");
    expect(r.read(0)).toBeNull();
    expect(String(r.read())).toBe("hello");
  });

  it("unpipe removes only pipe listeners", async () => {
    const r = new Readable({ read() {} });
    const userData = vi.fn();
    r.on("data", userData);
    const w = new Writable({
      write(_chunk: any, _enc: string, cb: () => void) {
        cb();
      },
    });
    r.pipe(w);
    r.unpipe(w);
    // (it waits after that, until someone asks for more)
    expect(r.readableFlowing).toBe(false);
    r.resume();
    r.push("kept");
    r.push(null);
    await new Promise((resolve) => r.once("end", resolve));
    expect(userData).toHaveBeenCalled();
  });

  it("objectMode write preserves string chunks", () => {
    const seen: unknown[] = [];
    const w = new Writable({
      objectMode: true,
      write(chunk: any, _enc: string, cb: () => void) {
        seen.push(chunk);
        cb();
      },
    });
    w.write("hello");
    w.end();
    expect(seen).toEqual(["hello"]);
    expect(typeof seen[0]).toBe("string");
  });

  it("Transform pushes falsy-but-defined outputs", () => {
    const t = new Transform({
      objectMode: true,
      transform(_chunk: any, _enc: string, cb: (err: null, data: unknown) => void) {
        cb(null, "");
      },
    });
    const chunks: unknown[] = [];
    t.on("data", (chunk: unknown) => chunks.push(chunk));
    t.write("x");
    t.end();
    expect(chunks).toContain("");
  });
});
