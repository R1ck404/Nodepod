// util.inspect, util.format and console print an error the way Node does: its
// stack, then its own properties (#175). Most cases are compared with the
// inspect of the Node that runs the tests.

import * as nodeUtil from "node:util";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import assert from "../polyfills/assert";
import { Buffer } from "../polyfills/buffer";
import { executeNodeBinary, initShellExec } from "../polyfills/child_process";
import { format, inspect } from "../polyfills/util";

const FRAMES = "\n    at f (/a.js:1:2)\n    at g (/b.js:3:4)";

/** The error with two fixed frames, or the given stack. */
function at<E extends Error>(err: E, stack: unknown = `${err}${FRAMES}`, props: object = {}): E {
  err.stack = stack as string;
  return Object.assign(err, props);
}

class ValidationError extends Error {}
class Foo extends Error {}
class Bar extends TypeError {}
class Named extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Custom";
  }
}

function circular(): Error {
  const err = at(new Error("m"));
  Object.defineProperty(err, "cause", { value: err });
  return err;
}

describe("inspect prints an error like Node", () => {
  const withCode = at(new Error("m"), undefined, { code: "X" });
  const cases: Record<string, unknown> = {
    "its stack": at(new Error("m")),
    "no message": at(new Error("")),
    "a message of two lines": at(new Error("one\ntwo")),
    "a message that is in the name": at(new Error("Error")),
    "no frames": at(new Error("m"), "Error: m"),
    "an empty stack": at(new Error("m"), ""),
    "no stack": Object.defineProperty(new Error("m"), "stack", { value: undefined }),
    "own properties": at(new Error("m"), undefined, { code: "X", n: 1, o: { a: 1, b: { c: { d: 1 } } } }),
    "own properties, no frames": at(new Error("m"), "Error: m", { code: "X" }),
    "a subclass": at(new ValidationError("m")),
    "a subclass not called Error": at(new Foo("m")),
    "a subclass of TypeError": at(new Bar("m")),
    "a class without a name": at(new (class extends Error {})("m")),
    "a name set by the class": at(new Named("m")),
    "a name the stack doesn't have": at(new Named("m"), `Error: m${FRAMES}`),
    "a name with the code": at(new TypeError("m"), `TypeError [ERR_X]: m${FRAMES}`, { code: "ERR_X" }),
    "a message set later": at(Object.create(Error.prototype), `Error: m${FRAMES}`, { message: "other" }),
    "a cause": at(new Error("m", { cause: at(new TypeError("c", { cause: "why" })) })),
    "a cause that is undefined": at(new Error("m", { cause: undefined })),
    "a cause, no frames": at(new Error("m", { cause: 1 }), "Error: m"),
    "the errors of an AggregateError": at(new AggregateError([at(new Error("a")), at(new Error("b"), "Error: b")], "m")),
    "in an object": { err: at(new Error("m")) },
    "deep in an object": { a: { b: { err: at(new Error("m")) } } },
    "with properties, deep in an object": { a: { b: { err: withCode } } },
    "with properties, too deep": { a: { b: [[withCode], 1] } },
    "in an array": [at(new Error("m")), 1],
    "in an array, no frames": [at(new Error("m"), "Error: m"), 1],
    "the same one twice": [withCode, withCode],
    "in a Map and a Set": new Map([["k", new Set([at(new Error("m"))])]]),
    "a message of two lines, in an object": { e: at(new Error("one\ntwo"), "Error: one\ntwo") },
    "accessors": Object.defineProperties(at(new Error("m")), {
      ab: { enumerable: true, get() { throw new Error("called"); }, set() {} },
      a: { enumerable: true, get() { throw new Error("called"); } },
      b: { enumerable: true, set() {} },
    }),
  };
  for (const [name, value] of Object.entries(cases)) {
    it(name, () => expect(inspect(value)).toBe(nodeUtil.inspect(value)));
  }

  it("an errors accessor, as esbuild's errors have, without calling it", () => {
    const err = Object.defineProperty(at(new Error("m")), "errors", {
      enumerable: true,
      get() { throw new Error("called"); },
      set() {},
    });
    expect(inspect(err)).toBe(`Error: m${FRAMES} {\n  errors: [Getter/Setter]\n}`);
  });

  it("itself as its cause", () => {
    expect(inspect(circular())).toBe(`<ref *1> Error: m${FRAMES} {\n  [cause]: [Circular *1]\n}`);
  });

  it("bytes, as execSync's errors have them", () => {
    const err = at(new Error("m"), "Error: m", { stdout: Buffer.from("hi"), output: [null, Buffer.alloc(0)] });
    expect(inspect(err)).toBe("[Error: m] { stdout: <Buffer 68 69>, output: [ null, <Buffer > ] }");
    expect(inspect(Buffer.alloc(51))).toBe(`<Buffer ${"00 ".repeat(50)}... 1 more byte>`);
    expect(inspect({ b: new Uint8Array(2) })).toBe("{ b: Uint8Array(2) [ 0, 0 ] }");
    expect(inspect([1, 2, 3], { maxArrayLength: 1 })).toBe("[ 1, ... 2 more items ]");
  });

  it("the full message of Chromium's own errors, whose stack has the end of it", () => {
    const err = at(new TypeError("Invalid URL"));
    Object.defineProperty(err, "message", { value: "Failed to construct 'URL': Invalid URL", enumerable: true });
    expect(inspect(err)).toBe(`TypeError: Failed to construct 'URL': Invalid URL${FRAMES}`);
  });

  it("the stack of Firefox and Safari, which has neither name nor message", () => {
    const err = at(new TypeError("m"), "f@/a.js:1:2\n@/b.js:3:4\nforEach@[native code]\n");
    expect(inspect(err)).toBe(
      "TypeError: m\n    at f (/a.js:1:2)\n    at /b.js:3:4\n    at forEach ([native code])",
    );
    expect(inspect(at(new Error("mail a@b.c"), "Error: mail a@b.c"))).toBe("[Error: mail a@b.c]");
  });
});

describe("format prints an error like Node", () => {
  const err = at(new Error("m"), undefined, { code: "X", o: { a: 1 } });
  class Loud extends Error {
    toString() { return "LOUD"; }
  }
  for (const args of [["%s", err], ["%s", at(new Loud("m"))], ["%O", at(new Error("m"))], ["a", err, "b"], [err]]) {
    it(args.map((arg) => typeof arg === "string" ? arg : arg.constructor.name).join(", "), () => {
      expect((format as (...a: unknown[]) => string)(...args)).toBe(nodeUtil.format(...args));
    });
  }
});

describe("Error.captureStackTrace", () => {
  const native = Error.captureStackTrace;
  const prepare = Error.prepareStackTrace;
  const stackDescriptor = Object.getOwnPropertyDescriptor(Error.prototype, "stack");
  // vitest has its own
  beforeEach(() => { (Error as { prepareStackTrace?: unknown }).prepareStackTrace = undefined; });
  afterEach(() => {
    Error.prepareStackTrace = prepare;
    Error.captureStackTrace = native;
    if (stackDescriptor) Object.defineProperty(Error.prototype, "stack", stackDescriptor);
    else delete (Error.prototype as { stack?: string }).stack;
  });

  async function run(source: string): Promise<any> {
    const vol = new MemoryVolume();
    vol.mkdirSync("/project", { recursive: true });
    vol.writeFileSync("/project/index.js", source);
    return (await new ScriptEngine(vol, { cwd: "/project" }).runFileTLA("/project/index.js")).exports;
  }

  it("starts with the message, and leaves out the frames the caller asks it to", async () => {
    const { err, plain } = await run([
      "class HttpError extends Error {",
      "  constructor(m) { super(m); this.name = 'HttpError'; Error.captureStackTrace(this, HttpError); }",
      "}",
      "function make() { return new HttpError('gone'); }",
      "exports.err = make();",
      "exports.plain = {};",
      "Error.captureStackTrace(exports.plain);",
    ].join("\n"));
    expect(err.stack.split("\n").slice(0, 2)).toEqual([
      "HttpError: gone",
      "    at make (/project/index.js:4:26)",
    ]);
    expect(plain.stack.split("\n")[1]).toBe("    at Object.<anonymous> (/project/index.js:7:7)");
    expect(Object.keys(plain)).toEqual([]);
  });

  it("gives prepareStackTrace the caller first", async () => {
    const { site, rest } = await run([
      "function here() {",
      "  const saved = Error.prepareStackTrace, holder = {};",
      "  Error.prepareStackTrace = (_, sites) => sites;",
      "  Error.captureStackTrace(holder, arguments[0]);",
      "  const sites = holder.stack;",
      "  Error.prepareStackTrace = saved;",
      "  return sites.map((s) => [s.getFileName(), s.getLineNumber()].join(':'));",
      "}",
      "exports.site = here()[0];",
      "exports.rest = here(here)[0];",
    ].join("\n"));
    expect(site).toBe("/project/index.js:4");
    expect(rest).toBe("/project/index.js:10");
  });
});

describe("an assertion error", () => {
  it("has the line of the assertion and shows what differed", () => {
    let err!: Error;
    try { assert.strictEqual(1, 2); } catch (e) { err = e as Error; }
    const text = inspect(err);
    expect(text).toMatch(/^AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:\n\n1 !== 2\n\n {4}at /);
    expect(text.split("\n")[4]).toContain("inspect-errors.test.ts");
    expect(text).toContain("actual: 1,\n  expected: 2,");
  });
});

describe("console", () => {
  it("prints the stack of an error a script logs", async () => {
    const vol = new MemoryVolume();
    vol.mkdirSync("/project", { recursive: true });
    vol.writeFileSync("/project/index.js", "\nconsole.error(Object.assign(new Error('boom'), { code: 'E' }));\n");
    initShellExec(vol, { cwd: "/project" });
    const { stderr } = await executeNodeBinary("/project/index.js", [], {
      cwd: "/project",
      env: {},
      volume: vol,
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });
    expect(stderr).toMatch(/^Error: boom\n {4}at Object\.<anonymous> \(\/project\/index\.js:2:29\)\n/);
    expect(stderr).toMatch(/ \{\n {2}code: 'E'\n\}\n$/);
  });
});
