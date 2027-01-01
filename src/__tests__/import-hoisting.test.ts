// The place of an `import` means nothing in an ES module: what it imports runs
// before the module's own code, and its names can be used above it. The
// expected values are what Node has for the same files.
import { describe, it, expect } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { ScriptEngine } from "../script-engine";
import { esmToCjs } from "../syntax-transforms";
import { SourceTextModule } from "../polyfills/vm";

type Files = Record<string, string>;

const LOG = "export const log = []";
/** Logs that it runs, and exports its name. */
const dep = (name: string, more = ""): string =>
  `import { log } from './log.mjs'\nlog.push('${name}')\nexport const ${name} = '${name}'\n${more}`;

/** What /app/m.mjs exports as `r`. */
async function resultOf(files: Files): Promise<unknown> {
  const vol = new MemoryVolume();
  vol.mkdirSync("/app", { recursive: true });
  const all = { "log.mjs": LOG, "a.mjs": dep("a"), "b.mjs": dep("b", "export default 'd'"), ...files };
  for (const [name, text] of Object.entries(all)) vol.writeFileSync(`/app/${name}`, text);
  const { exports } = (await new ScriptEngine(vol, { cwd: "/app" }).runFileTLA("/app/m.mjs")) as any;
  return exports.r;
}

describe("an import below other code", () => {
  const cases: Array<[name: string, source: string, expected: unknown]> = [
    ["every kind of import", "const r = [a, B, d, e, ns.b, all.a]\nimport { a } from './a.mjs'\nimport d, { b as B } from './b.mjs'\nimport e, * as ns from './b.mjs'\nimport * as all from './a.mjs'\nexport { r }", ["a", "b", "d", "d", "b", "a"]],
    ["the order the modules run in", "import { log } from './log.mjs'\nlog.push('m1')\nimport './b.mjs'\nlog.push('m2')\nimport './a.mjs'\nexport const r = [...log]", ["b", "a", "m1", "m2"]],
    ["a core module", "const r = [typeof readFileSync, sep]\nimport { readFileSync } from 'node:fs'\nimport { sep } from 'path'\nexport { r }", ["function", "/"]],
    ["below an exported declaration", "export const r = [a]\nimport { a } from './a.mjs'", ["a"]],
    ["below a default export", "export default a + 1\nimport { a } from './a.mjs'\nimport * as self from './m.mjs'\nexport const r = self.default", "a1"],
    ["below a directive and a comment", "'use strict' // c\n/* x */ const r = [a]\nimport { a } from './a.mjs'\nexport { r }", ["a"]],
    ["everything on one line", "const r=[a];import{a}from'./a.mjs';r.push(b);import{b}from'./b.mjs';export{r}", ["a", "b"]],
    ["between statements without semicolons", "let r = [a]\nimport { a } from './a.mjs'\n;[2].forEach((x) => r.push(x))\nconst q = b\nimport { b } from './b.mjs'\n(function () { r.push(q) })()\nexport { r }", ["a", 2, "b"]],
    ["in front of a function that is replaced", "f=g(f);import{a}from'./a.mjs';export function f(){return 1}function g(h){return()=>h()+a}export const r=f()", "1a"],
    ["next to createRequire", "import { createRequire } from 'node:module'\nconst require = createRequire(import.meta.url)\nconst { sep } = require('path')\nimport { a } from './a.mjs'\nexport const r = [sep, a]", ["/", "a"]],
  ];
  it.each(cases)("%s", async (_name, source, expected) => {
    expect(await resultOf({ "m.mjs": source })).toEqual(expected);
  });

  it("re-exports", async () => {
    expect(
      await resultOf({
        "x.mjs": "export const own = 1\nexport * from './a.mjs'\nexport { b as c, default } from './b.mjs'\nexport * as n from './b.mjs'\nexport const a = 'own'",
        "m.mjs": "const r = [x.own, x.a, x.c, x.default, x.n.b]\nimport * as x from './x.mjs'\nexport { r }",
      }),
    ).toEqual([1, "own", "b", "d", "b"]);
  });

  it("of a module that awaits: the code above it runs once, after it", async () => {
    expect(
      await resultOf({
        "t.mjs": "import { log } from './log.mjs'\nlog.push('t1')\nawait new Promise((r) => setTimeout(r, 1))\nlog.push('t2')\nexport const t = 't'",
        "m.mjs": "import { log } from './log.mjs'\nlog.push('m')\nexport const r = log\nimport { t } from './t.mjs'\nlog.push(t)",
      }),
    ).toEqual(["t1", "t2", "m", "t"]);
  });

  it("of a module that throws: the code above it doesn't run", async () => {
    await expect(
      resultOf({
        "bad.mjs": "throw new Error(typeof globalThis.__ran)",
        "m.mjs": "globalThis.__ran = true\nimport './bad.mjs'",
      }),
    ).rejects.toThrow(/^undefined/);
    expect((globalThis as any).__ran).toBeUndefined();
  });

  it("keeps the lines and columns of a stack trace", async () => {
    const r = await resultOf({
      "m.mjs": "\nlet r\n  try { f(a) } catch (e) { r = e.stack.match(/m\\.mjs:\\d+:\\d+/g) }\nimport { a } from './a.mjs'\n\nfunction f() {\n  throw new Error('x')\n}\nexport { r }",
    });
    expect((r as string[]).slice(0, 2)).toEqual(["m.mjs:7:9", "m.mjs:3:9"]);
  });

  it("in vm modules", async () => {
    const a = new SourceTextModule("export const a = 1;", { identifier: "a" });
    const m = new SourceTextModule("export const r = a + 1; import { a } from 'a';", { identifier: "m" });
    await m.link(() => a);
    await m.evaluate();
    expect((m.namespace as any).r).toBe(2);
  });

  it("stays where it is when only imports and functions are above it", () => {
    const code = "'use strict';\nimport a from 'a';\nfunction f() {}\nexport function g() {}\nexport * from 'b';\nimport c from 'c';\nf(a, c);";
    const lines = esmToCjs(code, { exportTarget: "m.exports", importCall: "imp", liveImports: true }).split("\n");
    expect(lines.map((line) => /imp\("(.)"\)/.exec(line)?.[1] ?? "")).toEqual(["", "a", "", "", "b", "c", ""]);
  });
});
