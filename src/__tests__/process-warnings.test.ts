// process.emitWarning(): what it prints and what listeners get, compared with
// the real node.
import { spawnSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { executeNodeBinary, initShellExec, exec } from "../polyfills/child_process";

const ON_WARNING = "process.on('warning', (w) => console.log(w instanceof Error, w.name, w.message, w.code, w.detail));";

async function run(source: string, execArgv: string[] = [], env: Record<string, string> = {}) {
  const vol = new MemoryVolume();
  vol.mkdirSync("/app", { recursive: true });
  vol.writeFileSync("/app/index.js", source);
  initShellExec(vol, { cwd: "/app" });
  const noShell = async () => ({ stdout: "", stderr: "", exitCode: 0 });
  return executeNodeBinary("/app/index.js", [], { cwd: "/app", env, volume: vol, exec: noShell }, { execArgv });
}

/** With the same process id, and without the frames, whose files differ. */
const comparable = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\(node:\d+\)/g, "(node:1)").replace(/\n {4}at .*/g, "");

describe("process.emitWarning", () => {
  const cases: Array<[name: string, source: string, options?: string[], env?: Record<string, string>]> = [
    ["a text", "process.emitWarning('a'); process.emitWarning('b')"],
    ["a type and a code", "process.emitWarning('a', 'Foo', 'C1'); process.emitWarning('b', { type: 'Foo', code: 'C2', detail: 'more' })"],
    ["a deprecation", "process.emitWarning('a', 'DeprecationWarning', 'D1')"],
    ["an error", "const e = new TypeError('a'); e.code = 'E1'; e.detail = 'more'; process.emitWarning(e, 'ignored')"],
    ["nothing to say", "process.emitWarning('')"],
    ["a function to start the stack at", "process.emitWarning('a', function f() {}); process.emitWarning('b', 'Foo', function f() {})"],
    ["after the code that gives it", "process.emitWarning('a'); console.error('b'); process.nextTick(() => console.error('c'))"],
    ["not when the process exits first", "process.emitWarning('a'); process.exit(0)"],
    ["the stack, when asked", "process.emitWarning('a', 'Foo', 'C1'); process.emitWarning('b', 'DeprecationWarning')", ["--trace-warnings"]],
    ["the stack of a deprecation, when asked", "process.traceDeprecation = true; process.emitWarning('a', 'DeprecationWarning'); process.emitWarning('b')"],
    ["--no-warnings", "process.emitWarning('a')", ["--no-warnings"]],
    ["NODE_NO_WARNINGS", "process.emitWarning('a')", [], { NODE_NO_WARNINGS: "1" }],
    ["--no-deprecation", "process.emitWarning('a', 'DeprecationWarning'); process.emitWarning('b')", ["--no-deprecation"]],
    ["NODE_OPTIONS", "process.emitWarning('a', 'DeprecationWarning'); process.emitWarning('b')", [], { NODE_OPTIONS: "--no-deprecation" }],
    ["process.noDeprecation", "process.noDeprecation = true; process.emitWarning('a', 'DeprecationWarning'); process.emitWarning('b')"],
    ["process.throwDeprecation", "process.throwDeprecation = true; process.on('uncaughtException', (e) => console.log(e.name, e.message)); process.emitWarning('a', 'DeprecationWarning')"],
    ["without its listener", "process.removeAllListeners('warning'); process.emitWarning('a')"],
    ["with process.emit replaced", "const emit = process.emit; process.emit = function (n, w) { return w.name === 'Foo' ? false : emit.apply(process, arguments) }; process.emitWarning('a', 'Foo'); process.emitWarning('b')"],
    ["a warning that is no error", "process.emit('warning', { name: 'a', message: 'b' })"],
    ["a label console doesn't know", "console.timeEnd('a')"],
    ["what it doesn't take", "for (const args of [[1], [{}], [null], ['a', 1], ['a', null], ['a', 'b', 1], ['a', { type: 1 }]]) try { process.emitWarning(...args) } catch (e) { console.log(e.name, e.code, e.message) }"],
    ["util.deprecate", "const u = require('util'); const f = u.deprecate((a, b) => a + b, 'f is old', 'D1'), g = u.deprecate(() => 2, 'g is old', 'D1'), h = u.deprecate(() => 3, 'h is old'); console.log(f(1, 2), f(3, 4), g(), h(), h())"],
    ["util.deprecate of a class", "const u = require('util'); class A { constructor(x) { this.x = x } static s() { return 7 } } const B = u.deprecate(A, 'A is old'); const b = new B(4); console.log(b.x, b instanceof A, B.s(), new (class extends B {})(5).x)"],
  ];
  it.each(cases)("%s", async (_name, source, options = [], env = {}) => {
    const code = ON_WARNING + source;
    const native = spawnSync(process.execPath, [...options, "-e", code], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "", ...env } });
    const ours = await run(code, options, env);
    expect(comparable(ours.stderr)).toBe(comparable(native.stderr));
    expect(comparable(ours.stdout)).toBe(comparable(native.stdout));
    expect(ours.exitCode).toBe(native.status);
  });

  it("starts the stack where the warning was given", async () => {
    const { stderr } = await run("function f() {\n  process.emitWarning('a');\n}\nf();", ["--trace-warnings"]);
    expect(stderr).toMatch(/^\(node:\d+\) Warning: a\n {4}at f \(\/app\/index\.js:2:11\)\n/);
  });

  it("can leave out some of them", async () => {
    const source = "process.emitWarning('a', 'Foo'); process.emitWarning('b', 'Bar', 'C1'); process.emitWarning('c')";
    const { stderr } = await run(source, ["--disable-warning=Foo", "--disable-warning", "C1"]);
    expect(stderr).toMatch(/^\(node:\d+\) Warning: c\n\(Use .*\)\n$/);
  });

  it("gets the options of node -e and -p", async () => {
    initShellExec(new MemoryVolume(), { cwd: "/" });
    const output = (command: string) =>
      new Promise((resolve) => exec(command, (_error: unknown, stdout: unknown, stderr: unknown) => resolve([String(stdout), String(stderr)])));
    expect(await output(`node --no-warnings -e "process.emitWarning('a'); console.log(1)"`)).toEqual(["1\n", ""]);
    expect(await output(`node --no-warnings -p "process.emitWarning('a'), 1"`)).toEqual(["1\n", ""]);
    expect(await output(`node -p "process.emitWarning('a'), 1"`)).toEqual(["1\n", expect.stringContaining("Warning: a\n")]);
  });
});
