// Stack traces name the file and the line it has: the transforms a module goes
// through (ESM to CommonJS, type stripping, top-level await) keep every
// statement on its line, and the compiled code is named after the file (#174).

import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import { stripTypeScript } from "../strip-typescript";
import { esmToCjs, stripTopLevelAwait } from "../syntax-transforms";

const lineCount = (text: string): number => text.split("\n").length;

/** Runs the file and returns the frames of `exports.stack` that are in the volume. */
async function framesOf(files: Record<string, string>, entry: string): Promise<string[]> {
  const vol = new MemoryVolume();
  for (const [path, source] of Object.entries(files)) {
    vol.mkdirSync(path.slice(0, path.lastIndexOf("/")) || "/", { recursive: true });
    vol.writeFileSync(path, source);
  }
  const engine = new ScriptEngine(vol, { cwd: "/project" });
  const { exports } = await engine.runFileTLA(entry);
  const stack = (exports as { stack: string }).stack;
  return stack.split("\n").filter((line) => line.includes("/project/")).map((line) => line.trim());
}

describe("stack traces", () => {
  it("name the file and line of an ES module, past its imports and exports", async () => {
    const frames = await framesOf({
      "/project/lib.mjs": [
        "import fs from 'node:fs';",
        "import path, { join,",
        "  sep } from 'node:path';",
        "import * as os from 'node:os';",
        "export { sep };",
        "export * from './other.mjs';",
        "export const a = 1, b = 2;",
        "export let c = 3",
        "export class K {}",
        "export default class D {}",
        "export function fail() {",
        "  return new Error('boom');", // 12
        "}",
      ].join("\n"),
      "/project/other.mjs": "export const other = 1;\n",
      "/project/index.mjs": [
        "#!/usr/bin/env node",
        "import {",
        "  fail,",
        "  a,",
        "} from './lib.mjs';",
        "",
        "export const stack = fail().stack;", // 7
      ].join("\n"),
    }, "/project/index.mjs");
    expect(frames).toEqual([
      "at fail (/project/lib.mjs:12:10)",
      "at <anonymous> (/project/index.mjs:7:22)",
    ]);
  });

  it("name the file and line of a CommonJS module, its first line included", async () => {
    const frames = await framesOf({
      "/project/lib.js": "exports.fail = () => new Error('first line');\n",
      "/project/index.js": "const { fail } = require('./lib.js');\n\nexports.stack = fail().stack;\n",
    }, "/project/index.js");
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatch(/^at exports\.fail \(\/project\/lib\.js:1:\d+\)$/);
    expect(frames[1]).toBe("at Object.<anonymous> (/project/index.js:3:17)");
  });

  it("name the line of a module with top-level await", async () => {
    const frames = await framesOf({
      "/project/index.mjs": [
        "import { setTimeout as sleep } from 'node:timers/promises';",
        "await sleep(1);",
        "const value = await",
        "  Promise.resolve(1);",
        "export const stack = new Error('later').stack;", // 5
      ].join("\n"),
    }, "/project/index.mjs");
    expect(frames).toEqual(["at <anonymous> (/project/index.mjs:5:22)"]);
  });

  it("name the line of a TypeScript file", async () => {
    const frames = await framesOf({
      "/project/server.ts": [
        "import { join as j } from 'node:path';",
        "import type { Foo } from './types';",
        "interface Options {",
        "  port: number;",
        "  host?: string;",
        "}",
        "type Handler =",
        "  | ((value: string) => void)",
        "  | null",
        "enum Color {",
        "  Red,",
        "  Green,",
        "}",
        "const load = async <",
        "  T,",
        ">(value: T): Promise<{",
        "  value: T;",
        "}> => ({ value });",
        "function start(options: {",
        "  port: number;",
        "}): Error {",
        "  return new Error(j('a', String(options.port)) as string);", // 22
        "}",
        "export const stack = start({ port: 1 }).stack;", // 24
      ].join("\n"),
    }, "/project/server.ts");
    expect(frames).toEqual([
      "at start (/project/server.ts:22:10)",
      "at <anonymous> (/project/server.ts:24:22)",
    ]);
  });

  it("show a path with a space in it percent-encoded, since V8 ignores such a name", async () => {
    const frames = await framesOf({
      "/project/my app/index.js": "\nexports.stack = new Error('x').stack;\n",
    }, "/project/my app/index.js");
    expect(frames).toEqual(["at Object.<anonymous> (/project/my%20app/index.js:2:17)"]);
  });

  it("use the name given for code that is no file of the project", async () => {
    const vol = new MemoryVolume();
    vol.writeFileSync("/<eval-1>.js", "\nexports.stack = new Error('x').stack;");
    const engine = new ScriptEngine(vol, { cwd: "/" });
    const { exports } = await engine.runFileTLA("/<eval-1>.js", { resolveDir: "/", sourceName: "[eval]" });
    expect((exports as { stack: string }).stack).toContain("at Object.<anonymous> ([eval]:2:17)");
  });
});

describe("transforms keep the number of lines", () => {
  const esm = [
    "import def, {",
    "  a,",
    "  b as c,",
    "} from './x';",
    "export {",
    "  a,",
    "  c as d,",
    "};",
    "export {",
    "  e,",
    "} from './y';",
    "export const f = 1",
    "export default function g() {}",
    "export default",
    "  a;",
    "last();",
  ];

  it("ESM to CommonJS, through the AST", () => {
    const source = esm.filter((_line, i) => i !== 13 && i !== 14).join("\n");
    const out = esmToCjs(source);
    expect(lineCount(out)).toBe(lineCount(source));
    expect(out.split("\n").at(-1)).toBe("last();");
  });

  it("ESM to CommonJS, through the regex fallback", () => {
    // two default exports: acorn rejects the module
    const source = esm.join("\n");
    const out = esmToCjs(source);
    expect(lineCount(out)).toBe(lineCount(source));
    expect(out.split("\n").at(-1)).toBe("last();");
  });

  it("top-level await", () => {
    const source = "const a = await\n\n  load();\nasync function f() {\n  await 1;\n}\nlast();";
    for (const mode of ["topLevelOnly", "full"] as const) {
      const out = stripTopLevelAwait(source, mode);
      expect(out.split("\n").at(-1)).toBe("last();");
      expect(lineCount(out)).toBe(lineCount(source));
    }
  });

  it("type stripping, without leaving a line break where one can't be", () => {
    const source = [
      "const f = async <",
      "  T,",
      ">(a: T) => a;",
      "const g = (a: string): string |",
      "  null => a;",
      "const h = (a: string): {",
      "  a: string;",
      "} => ({ a });",
      "class A implements B,",
      "  C {",
      "  private",
      "    readonly x = 1;",
      "}",
      "last();",
    ].join("\n");
    const out = stripTypeScript(source);
    expect(lineCount(out)).toBe(lineCount(source));
    expect(out.split("\n").at(-1)).toBe("last();");
    expect(() => new Function(`function last() {} class B {}\n${out}`)()).not.toThrow();
  });
});
