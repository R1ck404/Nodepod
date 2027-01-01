// The console of a script, compared with the real node.
import { spawnSync } from "node:child_process";
import * as nodeUtil from "node:util";
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import { Console } from "../polyfills/console";
import { executeNodeBinary, initShellExec } from "../polyfills/child_process";
import { format, inspect } from "../polyfills/util";

async function run(source: string, files: Record<string, string> = {}) {
  const vol = new MemoryVolume();
  vol.mkdirSync("/app", { recursive: true });
  for (const [name, text] of Object.entries({ "index.js": source, ...files })) vol.writeFileSync(`/app/${name}`, text);
  initShellExec(vol, { cwd: "/app" });
  return executeNodeBinary("/app/index.js", [], {
    cwd: "/app",
    env: {},
    volume: vol,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  });
}

describe("prints what node prints", () => {
  const withoutTimes = (text: string): string => text.replace(/\d+(?:\.\d+)?ms/g, "0ms");

  it.each([
    ["count", "console.count(); console.count('a'); console.count('a'); console.countReset('a'); console.count('a'); console.count('100%'); console.count(null)"],
    ["group", "console.group('g', 1); console.log('two\\nlines'); console.error('e'); console.group(); console.info({ a: 1 }); console.groupEnd(); console.warn('w'); console.groupEnd(); console.groupEnd(); console.log('out')"],
    ["groupCollapsed", "console.groupCollapsed('%s!', 'x'); console.dir({ a: 1 }); console.count(); console.log('%d%%', 5); console.log('100%%'); console.assert(false, 'no'); console.groupEnd(); console.log('100%%')"],
    ["time", "console.time('t'); console.timeLog('t', 'x', { a: 1 }); console.timeEnd('t'); console.time(); console.timeEnd()"],
    ["dir", "const o = { a: { b: { c: { d: 1 } } } }; console.dir(o); console.dir(o, { depth: 0 }); console.dir(o, { depth: null, compact: 9 }); console.dir('s'); console.dirxml('a', 1)"],
    ["assert", "console.assert(true, 'x'); console.assert(false); console.assert(false, 'a %s', 'b'); console.assert()"],
    ["table, of something else", "console.table(5); console.table('x'); console.table(null); console.table()"],
    ["methods on their own", "const { log, count, group } = console; log('l'); count(); group(); log('in')"],
    ["a method that is replaced", "const { log } = console; console.log = (...a) => log('new', ...a); console.count('c'); console.group('g'); console.log('x'); log('y')"],
    ["format", "console.log('%d %d %i %f %c|%s', 1.5, 2n, 3.7, '4.5', 'color: red', 'end')"],
    ["what doesn't print", "console.profile(); console.profileEnd(); console.timeStamp(); console.log(console === require('console'), console === globalThis.console, console instanceof console.Console)"],
  ])("%s", async (_name, source) => {
    const native = spawnSync(process.execPath, ["-e", source], { encoding: "utf8" });
    const { stdout, stderr } = await run(source);
    expect(withoutTimes(stdout)).toBe(withoutTimes(native.stdout));
    expect(withoutTimes(stderr)).toBe(withoutTimes(native.stderr));
  });
});

describe("console.table", () => {
  it.each([
    ["rows with properties", "[{ a: 1, b: 'x' }, { a: 2, c: true }]", [
      "┌─────────┬───┬─────┬──────┐",
      "│ (index) │ a │ b   │ c    │",
      "├─────────┼───┼─────┼──────┤",
      "│ 0       │ 1 │ 'x' │      │",
      "│ 1       │ 2 │     │ true │",
      "└─────────┴───┴─────┴──────┘",
    ]],
    ["chosen properties", "[{ a: 1, b: 2 }], ['b', 'z']", [
      "┌─────────┬───┬───┐",
      "│ (index) │ b │ z │",
      "├─────────┼───┼───┤",
      "│ 0       │ 2 │   │",
      "└─────────┴───┴───┘",
    ]],
    ["values among the rows", "{ a: { x: { y: 1 } }, b: 5, c: null }", [
      "┌─────────┬──────────┬────────┐",
      "│ (index) │ x        │ Values │",
      "├─────────┼──────────┼────────┤",
      "│ a       │ { y: 1 } │        │",
      "│ b       │          │ 5      │",
      "│ c       │          │ null   │",
      "└─────────┴──────────┴────────┘",
    ]],
    ["a Map", "new Map([['k', 1]])", [
      "┌───────────────────┬─────┬────────┐",
      "│ (iteration index) │ Key │ Values │",
      "├───────────────────┼─────┼────────┤",
      "│ 0                 │ 'k' │ 1      │",
      "└───────────────────┴─────┴────────┘",
    ]],
    ["a Set", "new Set(['b'])", [
      "┌───────────────────┬────────┐",
      "│ (iteration index) │ Values │",
      "├───────────────────┼────────┤",
      "│ 0                 │ 'b'    │",
      "└───────────────────┴────────┘",
    ]],
    ["wide characters", "[['日本', '🎉'], ['é', 'x']]", [
      "┌─────────┬────────┬──────┐",
      "│ (index) │ 0      │ 1    │",
      "├─────────┼────────┼──────┤",
      "│ 0       │ '日本' │ '🎉' │",
      "│ 1       │ 'é'    │ 'x'  │",
      "└─────────┴────────┴──────┘",
    ]],
    ["nothing", "[]", ["┌─────────┐", "│ (index) │", "├─────────┤", "└─────────┘"]],
  ])("draws %s", async (_name, args, lines) => {
    expect((await run(`console.table(${args})`)).stdout).toBe(lines.join("\n") + "\n");
  });
});

describe("console", () => {
  it("prints the stack with console.trace", async () => {
    const { stdout, stderr } = await run("function f() {\n  console.trace('a %s', 'b');\n}\nf();");
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^Trace: a b\n {4}at f \(\/app\/index\.js:2:11\)\n {4}at Object\.<anonymous> \(\/app\/index\.js:4:1\)\n/);
    expect((await run("console.trace()")).stderr).toMatch(/^Trace\n {4}at /);
  });

  it("shows an object with console.assert, as since Node 22", async () => {
    expect((await run("console.assert(0, { a: 1 })")).stderr).toBe("Assertion failed { a: 1 }\n");
  });

  it("is shared by the modules of a process", async () => {
    const { stdout } = await run("console.group('g'); console.count(); require('./other.js'); console.count(); console.log('x')", {
      "other.js": "console.count(); const { log } = console; console.log = (...a) => log('>', ...a)",
    });
    expect(stdout).toBe("g\n  default: 1\n  default: 2\n  > default: 3\n  > x\n");
    expect((await run("console.count()")).stdout).toBe("default: 1\n");
  });

  it("warns about labels that aren't there", async () => {
    const { stdout } = await run(
      "process.on('warning', (w) => console.log(w.message)); console.timeEnd('a'); console.time('b'); console.time('b'); console.countReset('c')",
    );
    expect(stdout.split("\n").filter(Boolean).sort()).toEqual([
      "Count for 'c' does not exist",
      "Label 'b' already exists for console.time()",
      "No such label 'a' for console.timeEnd()",
    ]);
  });

  it("clears a terminal, and nothing else", async () => {
    expect((await run("console.clear()")).stdout).toBe("\x1b[1;1H\x1b[0J");
    expect((await run("process.stdout.isTTY = false; console.clear()")).stdout).toBe("");
  });

  it("hands the arguments to onConsole", async () => {
    const calls: unknown[] = [];
    const vol = new MemoryVolume();
    vol.writeFileSync("/a.js", "const o = { a: 1 }; console.log('%o', o); console.group(); console.warn('%d', 1); console.count()");
    new ScriptEngine(vol, { onConsole: (method, args) => calls.push([method, ...args]) }).runFile("/a.js");
    expect(calls).toEqual([["log", "%o", { a: 1 }], ["warn", "  1"], ["log", "  default: 1"]]);
  });
});

describe("new Console()", () => {
  const collect = () => {
    const text: string[] = [];
    return { text, write: (s: string) => void text.push(s) };
  };

  it("prints to its streams", () => {
    const out = collect();
    const err = collect();
    const c = new Console(out, err);
    c.group("g");
    c.log("a\nb");
    c.warn("w");
    c.groupEnd();
    c.count();
    c.assert(false, "x");
    expect(out.text).toEqual(["g\n", "  a\n  b\n", "default: 1\n"]);
    expect(err.text).toEqual(["  w\n", "Assertion failed: x\n"]);
  });

  it("works without new, with options, and as a base class", () => {
    const out = collect();
    const c = Console({ stdout: out, groupIndentation: 4 });
    c.group();
    c.error("deep");
    class Sub extends (Console as any) {
      log(...args: unknown[]) { super.log("sub", ...args); }
    }
    const { log, count } = new (Sub as any)(out);
    log(1);
    count();
    expect(out.text).toEqual(["    deep\n", "sub 1\n", "sub default: 1\n"]);
  });
});

describe("util", () => {
  it("format() and inspect() take the same options as node's", () => {
    for (const args of [["%%"], ["%%", 1], ["a%%b", "x"], ["%s"], ["%d", "1.5"], ["%d", Symbol("x")], ["%i", 12n], ["%c%s", "css", "x"], ["%d", {}]]) {
      expect(format(...args)).toBe(nodeUtil.format(...args));
    }
    const custom = { [nodeUtil.inspect.custom]: () => "custom" };
    expect(inspect(custom)).toBe("custom");
    expect(inspect(custom, { customInspect: false })).toContain("[Function");
    expect(inspect({ a: { b: { c: { d: {} } } } }, { depth: null })).toBe("{\n  a: { b: { c: { d: {} } } }\n}");
  });
});
