// util.inspect and util.format. Most values are compared with the node that
// runs the tests. What differs between its versions (symbol keys, buffers)
// has the text of Node 22.22, the version this is.
import * as nodeUtil from "node:util";
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import { format, formatWithOptions, inspect, types } from "../polyfills/util";

class Foo {
  a = 1;
  get g() {
    return 5;
  }
}
class Bar extends Foo {
  b = [1, 2];
}
class Tagged {
  get [Symbol.toStringTag]() {
    return "Tag";
  }
}
class List extends Array {}

const list = <T>(length: number, item: (i: number) => T): T[] => Array.from({ length }, (_, i) => item(i));
const circular: Record<string, unknown> = { name: "c", list: [] };
circular.self = circular;
(circular.list as unknown[]).push(circular, { circular });
const noPrototype = <T extends object>(value: T): T => Object.setPrototypeOf(value, null);
const paragraph = "line one is here\nline two is here\nand a third line that is longer than the rest of them\n";

const values: Record<string, unknown> = {
  "primitives": [undefined, null, true, 1.5, -0, NaN, 10n, Symbol("a")],
  "quotes": ["it's", `it's "x"`, "it's \"x\" `y`", "a\nb\t\\\0\x7f\x1b", "\ud800a", "é😀"],
  "long texts": { paragraph, long: "x".repeat(200), in: { paragraph } },
  "nothing in it": [{}, [], new Map(), new Set(), new Uint8Array(), noPrototype({})],
  "keys": { a: 1, "b-c": 2, 3: 4, $d: 5, _e: 6, "": 7, "it's": 8, ["__proto__"]: 9 },
  "a package.json": { name: "my-package", version: "1.0.0", scripts: { build: "vite build", dev: "vite", test: "vitest run" }, dependencies: { react: "^19.0.0", vite: "^8.0.0" }, files: ["dist", "src", "README.md"] },
  "three deep": { a: { b: { c: {} } } },
  "five deep": { a: { b: { c: { d: { e: 1 } } } } },
  "itself": circular,
  "the same twice": ((same) => [same, same, { same }])({ s: 1 }),
  "classes": [new Foo(), new Bar(), new Tagged(), Foo, Bar, class {}, Foo.prototype, List.from([1, 2])],
  "functions": [function f() {}, () => {}, async () => {}, function* g() {}, async function* h() {}, Object.assign(() => {}, { x: 1 }), noPrototype(function z() {})],
  "without a prototype": [noPrototype({ a: 1 }), noPrototype([1]), noPrototype(new Map([[1, 2]])), noPrototype(new Set([1])), noPrototype(new Date(0))],
  "arrays with more": [Object.assign([1, 2], { x: "y", "-1": 3 }), [1, , 3, , , 6], new Array(5)],
  "collections": [new Map<unknown, unknown>([["a", 1], [{ x: 1 }, { y: 2 }]]), new Set([1, "a", { b: 2 }]), new WeakMap(), new WeakSet()],
  "nested collections": new Map([["k", new Map([["l", new Set([1, [2]])]])]]),
  "typed arrays": [new Uint8Array([1, 2, 3]), new Float64Array(3), new BigInt64Array(2), new Uint8Array(200)],
  "boxed": [Object(3), Object("abc"), Object(false), Object(Symbol("q")), Object(3n), Object.assign(Object("ab"), { x: 1 })],
  "dates and patterns": [new Date(0), new Date(NaN), /a\/b/gi, Object.assign(new Date(0), { x: 1 }), Object.assign(/a/, { x: 1 })],
  "arguments": (function (..._: unknown[]) { return arguments; })(1, "a"),
  "numbers": list(30, (i) => i * 7),
  "many numbers": list(150, (i) => i),
  "fractions": list(20, (i) => (i - 10) / 3),
  "words": list(27, (i) => `item${i}`),
  "words and numbers": list(20, (i) => (i % 2 ? i : `s${i}`)),
  "objects": list(8, (id) => ({ id })),
  "words of every length": list(12, (i) => "x".repeat(i * 3)),
  "a matrix": list(10, () => list(10, (i) => i)),
  "six, seven": [list(6, (i) => i), list(7, (i) => i)],
  "wide characters": ["日本", "한국어", "a", "bb", "ccc", "中", "文字", "x"],
  "many keys": Object.fromEntries(list(40, (i) => [`key${i}`, i])),
};

const optionSets: Record<string, nodeUtil.InspectOptions> = {
  "no options": {},
  "colors": { colors: true },
  "depth: 0": { depth: 0 },
  "depth: null": { depth: null },
  "compact: false": { compact: false },
  "compact: true": { compact: true },
  "compact: 1": { compact: 1 },
  "breakLength: 40": { breakLength: 40 },
  "breakLength: Infinity, compact: 10": { breakLength: Infinity, compact: 10 },
  "maxArrayLength: 2": { maxArrayLength: 2 },
  "maxStringLength: 5": { maxStringLength: 5 },
  "sorted": { sorted: true },
  "numericSeparator": { numericSeparator: true },
};

describe("inspect prints what node prints", () => {
  for (const [name, options] of Object.entries(optionSets)) {
    it.each(Object.entries(values))(`${name}: %s`, (_name, value) => {
      expect(inspect(value, options)).toBe(nodeUtil.inspect(value, options));
    });
  }

  it("one key on each line when it gets long", () => {
    expect(inspect(values["a package.json"])).toBe(`{
  name: 'my-package',
  version: '1.0.0',
  scripts: { build: 'vite build', dev: 'vite', test: 'vitest run' },
  dependencies: { react: '^19.0.0', vite: '^8.0.0' },
  files: [ 'dist', 'src', 'README.md' ]
}`);
  });

  it("getters, when asked", () => {
    const value = {
      get a() { return 1; },
      set a(_v) {},
      get b() { return { x: 1 }; },
      set c(_v: unknown) {},
      get d() { return null; },
    };
    for (const getters of [false, true, "get", "set"] as const) {
      expect(inspect(value, { getters })).toBe(nodeUtil.inspect(value, { getters }));
    }
  });

  it("hidden properties, when asked", () => {
    for (const value of [[1, 2], new Bar(), new Map([[1, { a: [] }]]), function f() {}]) {
      expect(inspect(value, { showHidden: true })).toBe(nodeUtil.inspect(value, { showHidden: true }));
    }
  });

  it("symbol keys and hidden keys", () => {
    const value = Object.defineProperty({ [Symbol("s")]: 1 }, "hidden", { value: 2 });
    expect(inspect(value)).toBe("{ [Symbol(s)]: 1 }");
    expect(inspect(value, { showHidden: true })).toBe("{ [hidden]: 2, [Symbol(s)]: 1 }");
  });

  it("buffers", () => {
    expect(inspect(new ArrayBuffer(4))).toBe("ArrayBuffer { [Uint8Contents]: <00 00 00 00>, byteLength: 4 }");
    expect(inspect(new DataView(new ArrayBuffer(3), 1))).toBe(
      "DataView {\n  byteLength: 2,\n  byteOffset: 1,\n  buffer: ArrayBuffer { [Uint8Contents]: <00 00 00>, byteLength: 3 }\n}",
    );
  });
});

describe("an object that prints itself", () => {
  it("gets the depth that is left, the options and inspect", () => {
    const value = {
      [inspect.custom](depth: number, options: any, inspectIt: unknown) {
        return `${depth} ${options.depth} ${options.extra} ${options.stylize("x", "special")} ${inspectIt === inspect}\nnext`;
      },
    };
    expect(inspect({ a: { value } }, { colors: true, extra: 1 } as object)).toContain("0 2 1 \x1b[36mx\x1b[39m true\n    next");
  });

  it("can give something else to print, or itself", () => {
    expect(inspect({ [inspect.custom]: () => ({ a: 1 }) })).toBe("{ a: 1 }");
    const self = { a: 1 };
    Object.defineProperty(self, inspect.custom, { value: () => self });
    expect(inspect(self)).toBe("{ a: 1 }");
  });

  it("isn't a proxy that has something for every name", () => {
    let calls = 0;
    const client = new Proxy({}, { get: () => () => calls++ });
    expect(inspect(client)).toBe("{}");
    expect(calls).toBe(0);
  });
});

describe("what a browser can't see or has of its own", () => {
  it("promises: pending, or the engine's own with their value", async () => {
    expect(inspect(new Promise(() => {}))).toBe("Promise { <pending> }");
    const vol = new MemoryVolume();
    vol.writeFileSync("/p.js", "module.exports = [Promise.resolve({ a: 1 }), Promise.reject(new RangeError('no')), new Promise(() => {})]; module.exports[1].catch(() => {})");
    const [resolved, rejected, pending] = new ScriptEngine(vol, { cwd: "/" }).runFile("/p.js").exports as unknown[];
    expect(inspect(resolved)).toBe("Promise { { a: 1 } }");
    expect(inspect(rejected)).toMatch(/^Promise \{\n {2}<rejected> RangeError: no\n {6}at /);
    expect(inspect(pending)).toBe("Promise { <pending> }");
  });

  it("the namespace of an ES module", async () => {
    const vol = new MemoryVolume();
    vol.writeFileSync("/d.mjs", "export let b = 1\nexport const a = { x: 1 }\nexport default 2");
    vol.writeFileSync("/m.mjs", "export * as ns from './d.mjs'");
    const { ns } = ((await new ScriptEngine(vol, { cwd: "/" }).runFileTLA("/m.mjs")) as any).exports;
    expect(inspect(ns)).toBe("[Module: null prototype] { a: { x: 1 }, b: 1, default: 2 }");
    expect(inspect({ x: { ns } }, { depth: 1 })).toBe("{\n  x: { ns: [Module: null prototype] }\n}".replace(/\n {2}|\n/g, " "));
    expect(types.isModuleNamespaceObject(ns)).toBe(true);
    expect(types.isModuleNamespaceObject({})).toBe(false);
  });

  // Node's own classes print themselves; a browser's don't
  function asInBrowser<T>(Class: { prototype: object }, get: () => T): T {
    const removed: [object, PropertyDescriptor][] = [];
    for (let proto = Class.prototype; proto; proto = Object.getPrototypeOf(proto)) {
      const own = Object.getOwnPropertyDescriptor(proto, inspect.custom);
      if (!own) continue;
      removed.push([proto, own]);
      delete (proto as any)[inspect.custom];
    }
    try {
      return get();
    } finally {
      for (const [proto, own] of removed) Object.defineProperty(proto, inspect.custom, own);
    }
  }

  it.each<[string, { prototype: object }, () => unknown, string]>([
    ["URLSearchParams", URLSearchParams, () => new URLSearchParams("a=1&b=2"), "URLSearchParams { 'a' => '1', 'b' => '2' }"],
    ["no URLSearchParams", URLSearchParams, () => new URLSearchParams(), "URLSearchParams {}"],
    ["Headers", Headers, () => new Headers({ "x-a": "1" }), "Headers { 'x-a': '1' }"],
    ["Blob", Blob, () => new Blob(["abc"], { type: "text/plain" }), "Blob { size: 3, type: 'text/plain' }"],
    ["AbortSignal", AbortSignal, () => new AbortController().signal, "AbortSignal { aborted: false }"],
  ])("%s", (_name, Class, create, expected) => {
    asInBrowser(Class, () => expect(inspect(create())).toBe(expected));
  });

  it("the engine's own TextDecoder", async () => {
    const vol = new MemoryVolume();
    vol.writeFileSync("/a.cjs", "module.exports = new TextDecoder('latin1')");
    const decoder = new ScriptEngine(vol, { cwd: "/" }).runFile("/a.cjs").exports as TextDecoder;
    expect(inspect(decoder)).toBe("TextDecoder { encoding: 'windows-1252', fatal: false, ignoreBOM: false }");
    expect(decoder.encoding).toBe("windows-1252");
  });

  it("URL and Response", () => {
    asInBrowser(URL, () => {
      expect(inspect(new URL("https://a.b/c?d=1"))).toMatch(/^URL \{\n {2}href: 'https:\/\/a\.b\/c\?d=1',\n {2}origin: 'https:\/\/a\.b',\n/);
      expect(inspect({ a: { url: new URL("https://a.b") } }, { depth: 1 })).toBe("{ a: { url: [URL] } }");
    });
    asInBrowser(Response, () => {
      expect(inspect(new Response(null, { status: 404 }))).toMatch(/^Response \{\n {2}status: 404,\n/);
    });
  });
});

describe("format", () => {
  const cases: unknown[][] = [
    ["%s", "a"], ["%s", 1n], ["%s", -0], ["%s", null], ["%s", { a: { b: 1 } }], ["%s", [1, [2]]], ["%s", new Foo()], ["%s", new Date(0)],
    ["%s", { toString: () => "own" }], ["%s", new (class { toString() { return "class"; } })()], ["%s", Symbol("a")], ["%s", () => 1],
    ["%d", "1.5"], ["%d", 1n], ["%d", "x"], ["%d", {}], ["%i", "42px"], ["%i", 1.9], ["%f", "1.5x"], ["%f", Symbol("a")],
    ["%j", { a: 1 }], ["%j", undefined], ["%j", circular], ["%o", [1, { a: 1 }]], ["%O", { a: { b: { c: {} } } }], ["%c%s", "css", "x"],
    ["%%"], ["%%", 1], ["a%%b", "x"], ["%s"], ["%s %s", "a"], ["%x", 1], ["100%", 1], ["a", "b", { c: 1 }], [1, "a", ["b"]], [], [undefined], ["", "a"],
  ];
  it.each(cases.map((args) => [nodeUtil.inspect(args), args] as const))("%s", (_name, args) => {
    expect(format(...args)).toBe(nodeUtil.format(...args));
  });

  it("with options", () => {
    expect(formatWithOptions({ colors: true }, "%s %O", "a", { b: 1 }, 2)).toBe(nodeUtil.formatWithOptions({ colors: true }, "%s %O", "a", { b: 1 }, 2));
    expect(() => formatWithOptions(null, "a")).toThrow('The "inspectOptions" argument must be of type object. Received null');
  });
});

describe("the settings of inspect", () => {
  it("can be changed for everything", () => {
    try {
      (inspect as any).defaultOptions = { depth: 0 };
      inspect.styles.number = "red";
      expect(inspect({ a: {} })).toBe("{ a: {} }");
      expect(inspect({ a: { b: 1 } })).toBe("{ a: [Object] }");
      expect(inspect(1, { colors: true })).toBe("\x1b[31m1\x1b[39m");
    } finally {
      inspect.defaultOptions.depth = 2;
      inspect.styles.number = "yellow";
    }
    expect(inspect.colors.grey).toEqual([90, 39]);
  });

  it("takes the arguments of old", () => {
    expect(inspect({ a: { b: 1 } }, false, 0, true)).toBe(nodeUtil.inspect({ a: { b: 1 } }, false, 0, true));
  });
});
