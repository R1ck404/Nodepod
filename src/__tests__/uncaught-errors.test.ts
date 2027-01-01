// What a process prints on stderr, compared with the real node (apart from
// the source line above an error and the version below it).
import { spawnSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { executeNodeBinary, initShellExec } from "../polyfills/child_process";

async function run(name: string, source: string, files: Record<string, string> = {}) {
  const vol = new MemoryVolume();
  vol.mkdirSync("/app", { recursive: true });
  for (const [file, text] of Object.entries({ [name]: source, ...files })) vol.writeFileSync(`/app/${file}`, text);
  initShellExec(vol, { cwd: "/app" });
  return executeNodeBinary(`/app/${name}`, [], {
    cwd: "/app",
    env: {},
    volume: vol,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  });
}

/** Without the frames, whose files differ. */
const withoutFrames = (text: string): string => text.replace(/\n {4}at .*?(?= \{\n|\n)/g, "");

describe("an error nobody catches", () => {
  const cases: Array<[name: string, source: string, expected: string]> = [
    ["an error", "throw new Error('boom')", "Error: boom\n"],
    ["another type of error", "throw new TypeError('boom')", "TypeError: boom\n"],
    ["an error with properties", "throw Object.assign(new RangeError('boom'), { code: 'E_X', info: { a: 1 } })", "RangeError: boom {\n  code: 'E_X',\n  info: { a: 1 }\n}\n"],
    ["an error with a cause", "throw new Error('boom', { cause: 'why' })", "Error: boom {\n  [cause]: 'why'\n}\n"],
    ["an error without a stack", "const e = new Error('boom'); e.stack = undefined; throw e", "[Error: boom]\n"],
    ["a string", "throw 'text'", "text\n"],
    ["a number", "throw 3", "3\n"],
    ["null", "throw null", "null\n"],
    ["an object", "throw { a: 1 }", "{ a: 1 }\n"],
  ];
  it.each(cases)("prints %s once", async (_name, source, expected) => {
    for (const file of ["index.js", "index.mjs"]) {
      const { stdout, stderr, exitCode } = await run(file, source);
      expect(withoutFrames(stderr)).toBe(expected);
      expect(stdout).toBe("");
      expect(exitCode).toBe(1);
    }
    const native = spawnSync(process.execPath, ["-e", source], { encoding: "utf8" });
    expect(withoutFrames(native.stderr.replace(/\r\n/g, "\n"))).toContain(`\n${expected}`);
  });

  it("starts with the place it was thrown", async () => {
    const { stderr } = await run("index.js", "const a = 1;\nfunction f() {\n  throw new Error('boom');\n}\nf();");
    expect(stderr).toMatch(/^Error: boom\n {4}at f \(\/app\/index\.js:3:9\)\n {4}at Object\.<anonymous> \(\/app\/index\.js:5:1\)\n/);
    expect(stderr.match(/boom/g)).toHaveLength(1);
  });

  it("names the file when a module can't be parsed", async () => {
    const { stderr } = await run("index.js", "require('./bad.js')", { "bad.js": "let a = ;" });
    expect(stderr).toMatch(/^SyntaxError: .*\/app\/bad\.js/);
    expect(stderr.match(/SyntaxError/g)).toHaveLength(1);
  });
});

describe("console", () => {
  it("sends warnings, traces and errors to stderr", async () => {
    const source = "for (const m of ['log', 'info', 'debug', 'warn', 'error']) console[m]('%s!', m); console.assert(false, 'assert')";
    const native = spawnSync(process.execPath, ["-e", source], { encoding: "utf8" });
    const { stdout, stderr } = await run("index.js", source);
    expect(stdout).toBe(native.stdout);
    expect(stderr).toBe(native.stderr);
    expect((await run("index.js", "console.trace('t')")).stdout).toBe("");
  });
});
