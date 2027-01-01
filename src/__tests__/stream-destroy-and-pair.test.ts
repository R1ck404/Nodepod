import { describe, it, expect } from "vitest";
import streamModule from "../polyfills/stream";

const stream = streamModule as any;

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("stream.isDestroyed and stream.destroy", () => {
  it("know a stream from something else", () => {
    const readable = new stream.Readable({ read() {} });
    expect(stream.isDestroyed(readable)).toBe(false);
    readable.destroy();
    expect(stream.isDestroyed(readable)).toBe(true);
    expect(stream.isDestroyed({} as never)).toBe(null);
  });

  it("destroy with an error of its own, as Node does", async () => {
    const readable = new stream.Readable({ read() {} });
    const seen: unknown[] = [];
    readable.on("error", (error: Error & { code?: string }) => seen.push(error.name, error.code));
    readable.on("close", () => seen.push("close"));
    stream.destroy(readable);
    await settle();
    expect(seen).toEqual(["AbortError", "ABORT_ERR", "close"]);
  });

  it("pass on the error they are given", async () => {
    const writable = new stream.Writable({ write(_chunk: unknown, _encoding: string, done: () => void) { done(); } });
    const mine = new Error("mine");
    let seen: unknown;
    writable.on("error", (error: Error) => { seen = error; });
    stream.destroy(writable, mine);
    await settle();
    expect(seen).toBe(mine);
  });
});

describe("stream.duplexPair", () => {
  it("gives two ends that read what the other writes", async () => {
    const [left, right] = stream.duplexPair();
    const seen: string[] = [];
    left.on("data", (chunk: unknown) => seen.push(`left ${chunk}`));
    right.on("data", (chunk: unknown) => seen.push(`right ${chunk}`));
    right.on("end", () => seen.push("right end"));
    left.write("one");
    right.write("two");
    await settle();
    left.end("three");
    await settle();
    expect([...seen].sort()).toEqual(["left two", "right end", "right one", "right three"]);
  });

  it("holds a write until the other end reads", async () => {
    const [left, right] = stream.duplexPair({ highWaterMark: 4 });
    const seen: string[] = [];
    left.write("aaaaaa", () => seen.push("written"));
    await settle();
    expect(seen).toEqual([]);
    expect(String(right.read())).toBe("aaaaaa");
    await settle();
    expect(seen).toEqual(["written"]);
  });

  it("carries objects", async () => {
    const [left, right] = stream.duplexPair({ objectMode: true });
    const message = { a: 1 };
    left.write(message);
    await settle();
    expect(right.read()).toBe(message);
  });
});
