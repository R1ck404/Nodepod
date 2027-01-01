import { describe, expect, it } from "vitest";
import { GrowingBytes } from "../helpers/growing-bytes";

const bytes = (...values: number[]) => new Uint8Array(values);

describe("GrowingBytes", () => {
  it("never changes what it was made from", () => {
    const original = bytes(1, 2, 3);
    const growing = new GrowingBytes(original);
    growing.write(bytes(9), 1);
    expect(original).toEqual(bytes(1, 2, 3));
    expect(growing.bytes).toEqual(bytes(1, 9, 3));
  });

  it("writes past the end, with zeros in between", () => {
    const growing = new GrowingBytes(bytes(1));
    growing.write(bytes(5), 3);
    expect(growing.bytes).toEqual(bytes(1, 0, 0, 5));
  });

  it("has zeros where the file was cut off before", () => {
    const growing = new GrowingBytes(bytes());
    growing.write(bytes(1, 2, 3, 4), 0);
    growing.resize(1);
    growing.resize(3);
    expect(growing.bytes).toEqual(bytes(1, 0, 0));
    growing.resize(1);
    growing.write(bytes(7), 3);
    expect(growing.bytes).toEqual(bytes(1, 0, 0, 7));
  });

  it("leaves lent bytes alone, also after the file was cut off", () => {
    const growing = new GrowingBytes(bytes());
    growing.write(bytes(1, 2, 3), 0);
    growing.lend();
    const lent = growing.bytes;
    growing.write(bytes(4), 3);
    expect(growing.bytes).toEqual(bytes(1, 2, 3, 4));
    growing.resize(1);
    growing.write(bytes(9, 9), 1);
    expect(growing.bytes).toEqual(bytes(1, 9, 9));
    expect(lent).toEqual(bytes(1, 2, 3));
  });

  it("does not copy everything for each write", () => {
    const growing = new GrowingBytes(bytes());
    const storages = new Set<ArrayBufferLike>();
    for (let i = 0; i < 10_000; i++) {
      growing.write(bytes(i & 255), i);
      storages.add(growing.bytes.buffer);
    }
    expect(growing.bytes.length).toBe(10_000);
    expect(growing.bytes[300]).toBe(300 & 255);
    expect(storages.size).toBeLessThan(20);
    growing.trim();
    expect(growing.bytes.buffer.byteLength).toBe(10_000);
  });
});
