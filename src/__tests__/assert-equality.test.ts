import { describe, it, expect } from "vitest";
import assert from "../polyfills/assert";

const fails = expect.objectContaining({ code: "ERR_ASSERTION" });

class Point {
  constructor(public x: number, public y: number) {}
}

const cyclic = (value: number) => {
  const object: Record<string, unknown> = { value };
  object.self = object;
  return object;
};

describe("assert.deepStrictEqual and assert.deepEqual", () => {
  const both: Array<[string, unknown, unknown]> = [
    ["nested objects", { a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }],
    ["keys in another order", { a: 1, b: 2 }, { b: 2, a: 1 }],
    ["sets of objects", new Set([{ a: 1 }, { b: 2 }]), new Set([{ b: 2 }, { a: 1 }])],
    ["maps with object keys", new Map([[{ a: 1 }, 1]]), new Map([[{ a: 1 }, 1]])],
    ["dates", new Date(5), new Date(5)],
    ["regular expressions", /a/gi, /a/gi],
    ["errors", new TypeError("x"), new TypeError("x")],
    ["typed arrays", new Uint8Array([1, 2]), new Uint8Array([1, 2])],
    ["boxed values", Object("a"), Object("a")],
    ["circular objects", cyclic(1), cyclic(1)],
    ["NaN", [NaN], [NaN]],
    ["arrays with holes", [, 1], [, 1]],
  ];
  it.each(both)("takes equal %s", (_name, actual, expected) => {
    assert.deepStrictEqual(actual, expected);
    assert.deepEqual(actual, expected);
    expect(() => assert.notDeepStrictEqual(actual, expected)).toThrow(fails);
    expect(() => assert.notDeepEqual(actual, expected)).toThrow(fails);
  });

  const neither: Array<[string, unknown, unknown]> = [
    ["a missing key", { a: 1, b: undefined }, { a: 1 }],
    ["another length", [1, 2], [1]],
    ["another date", new Date(5), new Date(6)],
    ["other flags", /a/g, /a/i],
    ["another message", new Error("x"), new Error("y")],
    ["other bytes", new Uint8Array([1]), new Uint8Array([2])],
    ["circular objects", cyclic(1), cyclic(2)],
    ["an array and an object", [], {}],
    ["a set and a map", new Set(), new Map()],
  ];
  it.each(neither)("refuses %s", (_name, actual, expected) => {
    expect(() => assert.deepStrictEqual(actual, expected)).toThrow(fails);
    expect(() => assert.deepEqual(actual, expected)).toThrow(fails);
    assert.notDeepStrictEqual(actual, expected);
    assert.notDeepEqual(actual, expected);
  });

  const onlyLoose: Array<[string, unknown, unknown]> = [
    ["a number and its text", { a: 1 }, { a: "1" }],
    ["null and undefined", { a: null }, { a: undefined }],
    ["zero and minus zero", [0], [-0]],
    ["another class", new Point(1, 2), { x: 1, y: 2 }],
    ["loose members of a set", new Set([1]), new Set(["1"])],
    ["loose keys of a map", new Map([[1, 2]]), new Map([["1", "2"]])],
  ];
  it.each(onlyLoose)("only deepEqual takes %s", (_name, actual, expected) => {
    assert.deepEqual(actual, expected);
    expect(() => assert.deepStrictEqual(actual, expected)).toThrow(fails);
  });
});

describe("assert.partialDeepStrictEqual", () => {
  it("looks for the expected part only", () => {
    assert.partialDeepStrictEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 2 } });
    assert.partialDeepStrictEqual(new Set([1, 2, 3]), new Set([3, 1]));
    assert.partialDeepStrictEqual(new Map([["a", 1], ["b", 2]]), new Map([["b", 2]]));
    assert.partialDeepStrictEqual([1, 2, 3], [1, 3]);
    expect(() => assert.partialDeepStrictEqual({ a: 1 }, { a: 1, b: 2 })).toThrow(fails);
    expect(() => assert.partialDeepStrictEqual({ a: 1 }, { a: "1" })).toThrow(fails);
    expect(() => assert.partialDeepStrictEqual([1, 2], [2, 1])).toThrow(fails);
  });
});

describe("assert.equal and assert.strictEqual", () => {
  it("compare NaN and zeros as Node does", () => {
    assert.equal(NaN, NaN);
    assert.equal(1, "1");
    assert.equal(0, -0);
    assert.strictEqual(NaN, NaN);
    assert.notStrictEqual(0, -0);
    expect(() => assert.notEqual(NaN, NaN)).toThrow(fails);
    expect(() => assert.strictEqual(0, -0)).toThrow(fails);
  });
});

describe("assert.Assert", () => {
  it("is strict unless told otherwise", () => {
    const strict = new assert.Assert();
    expect(() => strict.equal(1, "1")).toThrow(fails);
    expect(() => strict.deepEqual({ a: 1 }, { a: "1" })).toThrow(fails);
    const loose = new assert.Assert({ strict: false });
    loose.equal(1, "1");
    loose.deepEqual({ a: 1 }, { a: "1" });
    expect(() => loose.strictEqual(1, "1")).toThrow(fails);
  });

  it("needs new", () => {
    expect(() => (assert.Assert as unknown as () => void)()).toThrow(
      expect.objectContaining({ code: "ERR_CONSTRUCT_CALL_REQUIRED" }),
    );
  });
});

describe("assert.CallTracker", () => {
  it("counts the calls of a function", () => {
    const tracker = new assert.CallTracker();
    const tracked = tracker.calls((a: number, b: number) => a + b, 2);
    expect(tracked(1, 2)).toBe(3);
    expect(() => tracker.verify()).toThrow(fails);
    expect(tracker.report()).toMatchObject([{ actual: 1, expected: 2 }]);
    tracked.call("self", 3, 4);
    tracker.verify();
    expect(tracker.report()).toEqual([]);
    expect(tracker.getCalls(tracked)).toEqual([
      { thisArg: undefined, arguments: [1, 2] },
      { thisArg: "self", arguments: [3, 4] },
    ]);
    tracker.reset(tracked);
    expect(tracker.getCalls(tracked)).toEqual([]);
  });
});
